const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const {_electron}=require(process.env.SOVEREIGN_PLAYWRIGHT_PATH || "playwright");
(async()=>{
const root=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"sovereign-layout-smoke-"));
const profile=path.join(root,"profile"),workspace=path.join(root,"workspace");
fs.mkdirSync(workspace); fs.mkdirSync(path.join(profile,"User"),{recursive:true});
fs.writeFileSync(path.join(profile,"User","settings.json"),JSON.stringify({"workbench.colorTheme":"Sovereign Dark","window.titleBarStyle":"custom"}));
fs.writeFileSync(path.join(workspace,"example.js"),"export const sample = 42;\n"); for(let i=0;i<48;i++){const dir=path.join(workspace,"packages","feature-"+Math.floor(i/8));fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,"file-"+i+".ts"),"export const value = "+i+";\n");}
const release=process.argv[2]; if(!release) throw Error("Usage: node <smoke-script> <Sovereign installation directory>");
const app=await _electron.launch({executablePath:path.join(release,"Sovereign IDE.exe"),args:["--user-data-dir="+profile,"--extensions-dir="+profile+"/extensions","--skip-welcome","--skip-release-notes","--disable-workspace-trust",workspace],timeout:60000});
try {
 const page=await app.firstWindow();
 const part=id=>page.locator('[id="workbench.parts.'+id+'"]');
 const palette=page.locator(".quick-input-widget input").first();
 async function layout(option){
  await page.keyboard.press("Control+Shift+P");
  await palette.fill(">Sovereign Layout");
  await page.locator(".quick-input-widget").filter({visible:true}).locator(".monaco-list-row").filter({hasText:"Sovereign Layout"}).first().waitFor({timeout:5000});
  await palette.press("Enter");
  await page.getByText(option,{exact:true}).waitFor({timeout:10000});
  await page.getByText(option,{exact:true}).click();
  await page.waitForTimeout(650);
 }
 await page.getByText("example.js",{exact:true}).last().waitFor({timeout:50000});
 const coords=async()=>Promise.all(["sidebar","editor","panel","auxiliarybar"].map(async id=>[id,await part(id).boundingBox()]));
 await part("panel").waitFor({state:"visible",timeout:25000});
 await page.locator(".sovereign-title-wordmark").waitFor({state:"visible",timeout:10000});
 const fresh=Object.fromEntries(await coords());
 console.log("startup",fresh);
 assert(fresh.sidebar && fresh.editor && fresh.panel,"Chat, editor and Files should all be visible");
 assert(fresh.sidebar.x<fresh.editor.x && fresh.panel.y>fresh.editor.y,"Layout must dock Files below editor");
 await part("panel").getByText("Explorer",{exact:true}).first().click();
 await part("panel").getByText("example.js",{exact:true}).last().click();
 await page.screenshot({path:path.join(root,"files-below.png")});
 async function drag(panel,dock,{cancel=false,outside=false}={}){
  const grip=page.locator(".sovereign-dock-handle[data-panel="+panel+"]").filter({visible:true}).last();
  await grip.waitFor({timeout:10000});
  const start=await grip.boundingBox(); assert(start); console.log("drag", panel,dock,cancel,outside,await page.evaluate(({x,y})=>document.elementFromPoint(x,y)?.outerHTML.slice(0,190),{x:start.x+start.width/2,y:start.y+start.height/2}));
  await page.mouse.move(start.x+start.width/2,start.y+start.height/2);
  await page.mouse.down();
  await page.mouse.move(start.x+start.width/2+12,start.y+start.height/2+10,{steps:3});
  const overlay=page.locator(".sovereign-dock-overlay");
  await overlay.waitFor({state:"visible",timeout:5000});
  const target=await overlay.locator("[data-dock="+dock+"]").boundingBox(); assert(target);
  await page.mouse.move(outside?700:target.x+target.width/2,outside?400:target.y+target.height/2,{steps:9});
  if(!cancel && !outside && dock==="below") await page.screenshot({path:path.join(root,"drag-targets.png")});
  if(cancel)await page.keyboard.press("Escape");
  await page.mouse.up();
  await overlay.waitFor({state:"detached",timeout:5000});
  await page.waitForTimeout(500);
 }
 await drag("files","left",{cancel:true});
 assert((await part("panel").boundingBox()).y>(await part("editor").boundingBox()).y);
 await drag("files","left",{outside:true});
 assert((await part("panel").boundingBox()).y>(await part("editor").boundingBox()).y);
 await drag("files","left");
 await page.waitForTimeout(800);
 assert(await part("auxiliarybar").isVisible(),"Chat should move to the secondary column");
 await drag("files","right");
 await page.waitForTimeout(650);
 let positions=Object.fromEntries(await coords());
 await page.waitForFunction(()=>document.getElementById("workbench.parts.sidebar").getBoundingClientRect().left>document.getElementById("workbench.parts.editor").getBoundingClientRect().left,{},{timeout:8000});
 await drag("files","above");
 await page.waitForTimeout(650);
 positions=Object.fromEntries(await coords());
 await page.waitForFunction(()=>document.getElementById("workbench.parts.panel").getBoundingClientRect().top<document.getElementById("workbench.parts.editor").getBoundingClientRect().top,{},{timeout:8000});
 await drag("files","below");
 assert((await part("panel").boundingBox()).y>(await part("editor").boundingBox()).y);
 await layout("Expand Editor for Review");
 assert(!(await part("sidebar").isVisible()));
 await layout("Return from Review");
 assert(await part("sidebar").isVisible());
 assert(await part("panel").isVisible());
 await layout("Editor Only");
 assert(await part("editor").isVisible());
 assert(!(await part("sidebar").isVisible()) && !(await part("auxiliarybar").isVisible()) && !(await part("panel").isVisible()));
 await layout("Hide All Panels");
 assert(!(await part("editor").isVisible()) && !(await part("panel").isVisible()));
 await layout("Expand Editor for Review");
 assert(await part("editor").isVisible());
 await layout("Return from Review");
 assert(!(await part("editor").isVisible()));
 await layout("Dock Files Below Editor");
 assert(await part("editor").isVisible());
 await part("panel").getByText("Explorer",{exact:true}).first().click();
 await part("panel").getByText("example.js",{exact:true}).last().click();
 assert(await part("editor").getByText("example.js",{exact:true}).last().isVisible());
 await app.evaluate(({BrowserWindow})=>{const win=BrowserWindow.getAllWindows()[0];win.unmaximize();win.setSize(940,680);});
 await page.waitForTimeout(800);
 assert(!(await page.locator(".sovereign-title-wordmark").isVisible()),"Narrow layout should reclaim title bar space");
 const narrow=Object.fromEntries(await coords());
 assert(narrow.sidebar && narrow.panel && narrow.editor,"Narrow workspace retains all three parts");
 await drag("chat","above");
 assert((await part("panel").boundingBox()).y<(await part("editor").boundingBox()).y);
 await drag("chat","right");
 await page.waitForFunction(()=>document.getElementById("workbench.parts.sidebar").getBoundingClientRect().left>document.getElementById("workbench.parts.editor").getBoundingClientRect().left,{},{timeout:8000});
 const grip=page.locator(".sovereign-dock-handle[data-panel=chat]").filter({visible:true}).last();
 await grip.focus();
 await page.keyboard.press("Enter");
 await page.getByText("Dock left",{exact:true}).last().click();
 await page.waitForTimeout(500);
 await page.waitForFunction(()=>document.getElementById("workbench.parts.sidebar").getBoundingClientRect().left<document.getElementById("workbench.parts.editor").getBoundingClientRect().left,{},{timeout:8000});
 console.log("48-file real drag, cancel, invalid drop, chat and Files docking, keyboard and narrow window passed",root,narrow);
 await page.screenshot({path:path.join(root,"narrow.png")});
} catch(error) {const p=await app.firstWindow();await p.screenshot({path:path.join(root,"failure.png")});console.error(root);throw error}
finally {await app.close()}
})().catch(e=>{console.error(e);process.exitCode=1})
