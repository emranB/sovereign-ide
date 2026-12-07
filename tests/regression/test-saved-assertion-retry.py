"""Replay saved native provider actions for a failing public assertion in an isolated workspace."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import runpy
import secrets
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[2]
NATIVE = runpy.run_path(str(ROOT/"tools/benchmarks/live-recovery.py"))
SMALL, LARGE = NATIVE["TIERS"][:2]


def replay(binary, case, out, restart=False, syntax=None):
    saved = json.loads((case/"messages.json").read_text())
    old = str(case/"workspace")
    ws = out/"workspace"
    ws.mkdir(parents=True)
    files = subprocess.check_output(["git","ls-tree","-r","--name-only","HEAD"],cwd=old).decode().splitlines()
    for name in files:
        target = ws/name
        target.parent.mkdir(parents=True,exist_ok=True)
        target.write_bytes(subprocess.check_output(["git","show","HEAD:"+name],cwd=old))
    for args in (["init","-q"],["add","."],["-c","user.name=Test","-c","user.email=t@localhost","commit","-qm","initial"]):
        subprocess.run(["git",*args],cwd=ws,check=True)
    instruction = saved[0]["parts"][0]["text"]
    model_steps = {SMALL:[], LARGE:[]}
    for index,message in enumerate(saved[1:],1):
        info=message["info"]
        if info["role"]!="assistant" or not info.get("finish") or info.get("error"): continue
        calls=[{"function":{"name":p["tool"],"arguments":json.loads(json.dumps(p["state"]["input"]).replace(old,str(ws)))}}
               for p in message["parts"] if p["type"]=="tool" and p["callID"].startswith("call_") and (syntax or not p["state"]["input"].get("automatic"))]
        if info["finish"]=="tool-calls" and not calls: continue
        text=next((p["text"] for p in message["parts"] if p["type"]=="text" and not p.get("synthetic")),"")
        model_steps[info["modelID"]].append((index,calls,text,info["finish"]))
    if syntax:
        edits=[(i,c) for i,c,_,_ in model_steps[LARGE] if any(call["function"]["name"]=="edit" for call in c)]
        proposed=edits[-1][1][0]["function"]["arguments"]
        previous=edits[-2][1][0]["function"]["arguments"]["newString"]
        before_id=next(p["snapshot"] for p in saved[edits[-2][0]]["parts"] if p["type"]=="step-finish")
        if syntax=="parser":
            # Deliberate full-span edit of the saved broken postimage exercises recovery
            # from an existing parser regression separately from overlap prevention.
            wanted=(case/"workspace/server.mjs").read_text()
            proposed.update(oldString=previous,newString=wanted)
    wire=[]
    position={model:0 for model in model_steps}
    class Provider(BaseHTTPRequestHandler):
        def log_message(self,*_): pass
        def do_GET(self):
            self.send_response(200); self.end_headers()
            self.wfile.write(json.dumps({"models":[{"name":t} for t in model_steps],"data":[{"id":t} for t in model_steps]}).encode())
        def do_POST(self):
            b=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            tag=b["model"]; tools=b.get("tools") or []
            index=None; calls=[]; content="Reported outcome."; finish="stop"
            if tools and tag in model_steps and position[tag]<len(model_steps[tag]):
                index,calls,content,finish=model_steps[tag][position[tag]]
                position[tag]+=1
            latest=b["messages"][-1].get("content","")
            wire.append(dict(model=tag,step=index,tools=len(tools),prefix=latest.split("Session recovery record.")[0][:2600]))
            row={"model":tag,"message":{"content":content,"tool_calls":calls},"done":True,"done_reason":"length" if finish=="length" else "stop"}
            self.send_response(200); self.send_header("Content-Type","application/x-ndjson" if b.get("stream") else "application/json"); self.end_headers()
            self.wfile.write((json.dumps(row)+"\n").encode())
    provider=ThreadingHTTPServer(("127.0.0.1",0),Provider)
    threading.Thread(target=provider.serve_forever,daemon=True).start()
    cfg=json.loads(subprocess.check_output(["node",str(ROOT/"release/local-config.mjs")]))
    cfg["provider"]["ollama"]["options"]["baseURL"]=f"http://127.0.0.1:{provider.server_port}/v1"
    cfg["indexing"]["enabled"]=True
    cfg["indexing"]["ollama"]["baseUrl"]=f"http://127.0.0.1:{provider.server_port}"
    commands=json.loads((ws/"sovereign.verify.json").read_text())["success"]
    cfg["permission"]={"*":"deny",**{t:"allow" for t in ("read","glob","grep","edit","task","todowrite","background_process","codebase_search")},
                       "bash":{"*":"deny",**{c:"allow" for c in commands.values()},"git status*":"allow","ls":"allow"},"external_directory":"deny"}
    cfg["immutable_inputs"]={name:hashlib.sha256((ws/name).read_bytes()).hexdigest() for name in files if name not in ("server.mjs","public/index.html","public/app.js","public/style.css")}
    route=out/"routing"; route.write_text(json.dumps({"suite":"gemma","autoEscalation":True}))
    secret=secrets.token_hex(16)
    env=dict(os.environ,KILO_CONFIG_CONTENT=json.dumps(cfg),KILO_SERVER_PASSWORD=secret,KILO_DISABLE_MODELS_FETCH="1",KILO_DISABLE_AUTOUPDATE="1",
             SOVEREIGN_AUTO_SWITCH_FILE=str(route),XDG_CONFIG_HOME=str(out/"config"),XDG_STATE_HOME=str(out/"state"),XDG_DATA_HOME=str(out/"data"),NODE_OPTIONS="--test-reporter=tap")
    with NATIVE["backend"](binary,"bun",out,env) as url:
        def req(path,body=None):
            headers={"Authorization":"Basic "+base64.b64encode(("kilo:"+secret).encode()).decode(),"Content-Type":"application/json","x-kilo-directory":str(ws)}
            with urlopen(Request(url+path,None if body is None else json.dumps(body).encode(),headers),timeout=240) as reply:return json.load(reply)
        sid=req("/session",{})["id"]
        try: req("/session/"+sid+"/message",{"agent":"code","model":{"providerID":"ollama","modelID":SMALL},"parts":[{"type":"text","text":instruction}]})
        finally: (out/"provider.json").write_text(json.dumps(wire,indent=2))
        msgs=req("/session/"+sid+"/message"); (out/"messages.json").write_text(json.dumps(msgs))
    provider.shutdown()
    assert not any("Continue your interrupted answer" in r["prefix"] for r in wire)
    if syntax:
        later=[r["prefix"] for r in wire if r["model"]==LARGE and r["step"] and r["step"]>edits[-1][0]]
        assert later and any("Reported source server.mjs:" in r for r in later),later
        if syntax=="guard":
            assert any("Edit would duplicate the existing multiline suffix" in r and "850 characters" in r for r in later),later
            assert (ws/"server.mjs").read_text().rstrip()==previous.rstrip()
            subprocess.run(["node","--check","server.mjs"],cwd=ws,check=True)
            rejected=[p for m in msgs for p in m["parts"] if p.get("tool")=="edit" and "Edit would duplicate" in p["state"].get("error","")]
            assert len(rejected)==1
            assert any("does not provide an export named" in r for r in later),later
        else:
            assert any(all(t in r for t in ("Previously passed build at checkpoint "+before_id,"Reported source server.mjs:88","} req) body += chunk;","Unexpected token")) for r in later),later
        print("Passed",syntax,"path in",len(later),"subsequent 26B requests; native requests",position)
        return
    if restart:
        retries=[r for r in wire if r["model"]==LARGE and "Caller smoke.test.mjs:52" in r["prefix"]]
        assert retries, [(r["step"],r["prefix"][:120]) for r in wire]
        for r in retries:
            prefix=r["prefix"]
            assert all(t in prefix for t in ("actual: []","expected: [","'Day'","'Night'","'Relief'","await stop();","await start();","await request(", "loadTasks = async", "loadTasks();")),prefix
            assert "different short, unique oldString" not in prefix
        assert any("public/app.js" in r["prefix"] and "added no new source lines" in r["prefix"] for r in retries),retries[-1]
        assert "repeated-failure" in json.dumps(msgs[-1])
        print("Passed saved restart assertion and observed implementation in",len(retries),"26B retries; native requests",position)
        return
    full=[r for r in wire if r["model"]==LARGE and "Outer public call smoke.test.mjs:48" in r["prefix"]]
    assert any(all(t in r["prefix"] for t in ("expected: 200","actual: 404","Promise.all(tasks.map","await loadTasks()","await saveTasks(tasks)")) for r in full),[(r["step"],r["prefix"][:140]) for r in wire]
    assert any("already inspected" in r["prefix"] or "added no new source lines" in r["prefix"] for r in full)
    assert any("Repair stopped (repeated-failure)" in p.get("text","") and "added no new source lines" in p["text"] for p in msgs[-1]["parts"])
    assert position[LARGE]<len(model_steps[LARGE]),position
    print("Passed. Saved native action counts replayed",position,"public outer frame present on",len(full),"26B requests.")


if __name__=="__main__":
    a=argparse.ArgumentParser(description=__doc__)
    for name in ("binary","case","output"): a.add_argument(name,type=Path)
    a.add_argument("--restart",action="store_true")
    a.add_argument("--syntax",choices=["guard","parser"])
    args=a.parse_args()
    replay(args.binary.resolve(),args.case.resolve(),args.output.resolve(),args.restart,args.syntax)
