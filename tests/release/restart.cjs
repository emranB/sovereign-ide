const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const {_electron}=require(process.env.SOVEREIGN_PLAYWRIGHT_PATH || "playwright");
(async()=>{
 const root=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"sovereign-layout-restart-")),profile=path.join(root,"profile"),workspace=path.join(root,"workspace");
 fs.mkdirSync(workspace);fs.writeFileSync(path.join(workspace,"example.js"),"export const sample = 42;\n");
 const release=process.argv[2]; if(!release) throw Error("Usage: node <smoke-script> <Sovereign installation directory>");
 const executablePath=path.join(release,"Sovereign IDE.exe");
 const args=["--user-data-dir="+profile,"--extensions-dir="+profile+"/extensions","--skip-welcome","--skip-release-notes","--disable-workspace-trust",workspace];
 async function run(check){
  const app=await _electron.launch({executablePath,args,timeout:60000});
  try{
   const page=await app.firstWindow();await page.locator(".sovereign-workbench").first().waitFor({timeout:25000});
   const part=id=>page.locator('[id="workbench.parts.'+id+'"]');
   async function layout(option){
    await page.getByRole("button",{name:"Layout",exact:true}).click();
    await page.getByText(option,{exact:true}).last().click();
   }
   await check(page,part,layout);
  }catch(e){await (await app.firstWindow()).screenshot({path:path.join(root,"restart-failure.png")});throw e}
  finally{await app.close()}
 }
 await run(async(page,part,layout)=>{
  await part("panel").waitFor({state:"visible",timeout:25000});
  await layout("Hide All Panels");
  await part("editor").waitFor({state:"hidden",timeout:8000});
 });
 await run(async(page,part,layout)=>{
  for(const p of ["editor","sidebar","panel","auxiliarybar"]) await part(p).waitFor({state:"hidden",timeout:12000});
  await page.screenshot({path:path.join(root,"empty-after-restart.png")});
  await layout("Dock Files Below Editor");
  await part("editor").waitFor({state:"visible"});
  await part("panel").waitFor({state:"visible"});
 });
 await run(async(page,part)=>{
  await part("editor").waitFor({state:"visible"});
  await part("panel").waitFor({state:"visible"});
  assert(await part("sidebar").isVisible());
  await page.locator('[data-panel="chat"].sovereign-dock-handle').waitFor({timeout:20000});
  const search = page.locator('[id="workbench.parts.activitybar"]').getByRole("tab", { name: /^Search/ });
  await search.click();
  await page.locator('[data-panel="chat"].sovereign-dock-handle').waitFor({state:"hidden"});
 });
 await run(async(page,part,layout)=>{
  await page.locator('[data-panel="chat"].sovereign-dock-handle').waitFor({timeout:20000});
  await page.screenshot({path:path.join(root,"restored-after-restart.png")});
  await layout("Hide Chat");
  await part("sidebar").waitFor({state:"hidden"});
 });
 await run(async(page,part)=>{
  await part("panel").waitFor({state:"visible"});
  assert(!(await part("sidebar").isVisible()));
 });
 console.log("Five launches: empty layout, Agent startup after Search, and explicit Hide Chat persist",root);
})().catch(e=>{console.error(e);process.exitCode=1});
