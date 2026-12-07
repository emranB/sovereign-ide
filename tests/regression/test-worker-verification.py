"""Exercise native worker verification, duplicate suppression and verified parent repair."""
import argparse
import base64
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
NATIVE = runpy.run_path(str(ROOT / "tools/benchmarks/live-recovery.py"))
SMALL, LARGE = NATIVE["TIERS"][:2]
TASK = "Repair the verified implementation using the worker findings."


def replay(binary, out, first, second, contract=False):
    ws = out / "workspace"
    ws.mkdir(parents=True)
    target = ws / "value.txt"
    target.write_text("initial")
    command = "node check.cjs"
    (ws / "check.cjs").write_text("if(require('fs').readFileSync('value.txt','utf8')!=='fixed'){console.error('value incomplete');process.exit(3)}")
    repaired="fixed"
    if contract:
        target=ws/"service.mjs"
        target.write_text("export function openClient() {\n  return { unavailable: true };\n}\n")
        repaired="export function openClient() {\n  return { ready() {} };\n}\n"
        (ws/"README.md").write_text("Keep the public openClient factory export.\n")
        (ws/"usage.mjs").write_text('import { openClient } from "./service.mjs";\nconst client = openClient();\nclient.ready();\n')
        command="node usage.mjs"
    (ws / "sovereign.verify.json").write_text(json.dumps({"test":command}))
    for args in (["init","-q"],["add","."],["-c","user.name=Test","-c","user.email=t@localhost","commit","-qm","initial"]):
        subprocess.run(["git",*args],cwd=ws,check=True)
    tiers=[SMALL]
    prompt="Verify the project and report the check results."
    parent=[]
    child=[]
    worker_thinking=[]
    class Provider(BaseHTTPRequestHandler):
        def log_message(self,*_): pass
        def do_GET(self):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps({"models":[{"name":t} for t in tiers],"data":[{"id":t} for t in tiers]}).encode())
        def do_POST(self):
            b=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            tag=b["model"]
            tools={t["function"]["name"] for t in b.get("tools",[])}
            texts=[m["content"] for m in b["messages"] if m["role"]=="user" and isinstance(m["content"],str)]
            worker=prompt in texts
            delta={"content":"Reported the observed outcome."}
            def call(tool,args):
                return {"tool_calls":[{"type":"function","function":{"name":tool,"arguments":args}}]}
            if "edit" in tools and worker:
                child.append(b["messages"])
                worker_thinking.append(b.get("think"))
                if len(child)<=2:
                    tool = (first, second)[len(child)-1]
                    if tool == "bash":
                        delta = call("bash", {"command":command})
                    elif tool == "verify":
                        delta = call("background_process", {"action":"verify","command":command})
                    else:
                        delta = call("background_process", {"action":"verify_project"})
            elif "edit" in tools and TASK in texts:
                parent.append(b["messages"])
                if contract and len(parent)==1:
                    delta=call("read",{"filePath":str(ws/"README.md")})
                elif len(parent)==(2 if contract else 1):
                    delta=call("task",{"description":"Verify project","prompt":prompt,"subagent_type":"general"})
                elif contract and len(parent)==3:
                    delta=call("read",{"filePath":str(ws/"usage.mjs")})
                elif len(parent)==(4 if contract else 2):
                    delta=call("read",{"filePath":str(target)})
                elif len(parent)==(5 if contract else 3):
                    delta=call("write",{"filePath":str(target),"content":repaired})
            self.send_response(200);self.send_header("Content-Type","application/x-ndjson");self.end_headers()
            for chunk in ({"message":delta},{"message":{},"done":True,"done_reason":"stop"}):
                self.wfilewrite(chunk,tag)
        def wfilewrite(self,chunk,tag):
            self.wfile.write((json.dumps({"model":tag,**chunk})+chr(10)).encode())
    server=ThreadingHTTPServer(("127.0.0.1",0),Provider)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    secret=secrets.token_hex(16)
    cfg=json.loads(subprocess.check_output(["node",str(ROOT/"release/local-config.mjs")]))
    cfg["provider"]["ollama"]["options"]["baseURL"]=f"http://127.0.0.1:{server.server_port}/v1"
    cfg["indexing"]["enabled"]=False
    cfg["permission"]={"*":"deny","read":"allow","task":"allow","edit":"allow","background_process":"allow","bash":{"*":"deny",command:"allow"}}
    route=out/"routing";route.write_text(json.dumps({"suite":"gemma","autoEscalation":False,"thinkMode":True}))
    env=dict(os.environ,KILO_CONFIG_CONTENT=json.dumps(cfg),KILO_SERVER_PASSWORD=secret,KILO_DISABLE_MODELS_FETCH="1",KILO_DISABLE_AUTOUPDATE="1",
             SOVEREIGN_AUTO_SWITCH_FILE=str(route),XDG_CONFIG_HOME=str(out/"config"),XDG_STATE_HOME=str(out/"state"),XDG_DATA_HOME=str(out/"data"))
    with NATIVE["backend"](binary,"bun",out,env) as url:
        def req(path,body=None):
            headers={"Authorization":"Basic "+base64.b64encode(("kilo:"+secret).encode()).decode(),"Content-Type":"application/json","x-kilo-directory":str(ws)}
            with urlopen(Request(url+path,None if body is None else json.dumps(body).encode(),headers),timeout=180) as reply:return json.load(reply)
        sid=req("/session",{})["id"]
        req("/session/"+sid+"/message",{"agent":"code","model":{"providerID":"ollama","modelID":SMALL},"parts":[{"type":"text","text":TASK}]})
        messages=req("/session/"+sid+"/message")
        (out/"messages.json").write_text(json.dumps(messages))
        task_parts=[p for m in messages for p in m["parts"] if p.get("tool")=="task"]
        assert len(task_parts)==1,task_parts
        task=task_parts[0]["state"]
        assert "Returning the failure to the parent" in task["output"],task
        assert ("client.ready is not a function" if contract else "value incomplete") in task["output"]
        events=req("/session/"+task["metadata"]["sessionId"]+"/message")
        checks=[p["state"] for m in events for p in m["parts"] if p.get("tool") in ("bash","background_process")]
        assert len(checks)==2
        if first=="bash":
            assert checks[0]["metadata"]["exit"]==3
            assert "Exit code 3" in json.dumps(child[1])
        elif first=="verify":
            assert checks[0]["metadata"]["exitCode"]==3
        else:
            assert checks[0]["metadata"]["checks"][0]["processID"]
        assert checks[1]["metadata"]["workerVerificationStopped"] and "checks" not in checks[1]["metadata"]
        assert worker_thinking == [False, True], worker_thinking
        assert len(child)==2 and "distinct correction" in json.dumps(child[1])
        assert "Returning the failure to the parent" in json.dumps(parent[2 if contract else 1])
        if contract:
            def prefix(index):
                return parent[index][-1]["content"].split("Session recovery record.",1)[0]
            assert "Read the public caller at usage.mjs:3" in prefix(2),prefix(2)
            assert "Read its current definition" in prefix(3),prefix(3)
            for fact in ("client.ready is not a function","client.ready();","openClient()","return { unavailable: true };","Keep the public openClient"):
                assert fact in prefix(4), (fact,prefix(4))
            assert len(prefix(4))<1700
        assert target.read_text()==repaired and any(p.get("state",{}).get("title")=="Project verification passed" for m in messages for p in m["parts"])
    server.shutdown()
    print(first,second,"passed: two worker requests, one check process, confirmed parent handoff and verified parent repair.",flush=True)


if __name__=="__main__":
    a=argparse.ArgumentParser(description=__doc__)
    a.add_argument("binary",type=Path);a.add_argument("output",type=Path)
    args=a.parse_args()
    replay(args.binary.resolve(),args.output.resolve()/"contract","verify_project","verify_project",contract=True)
    for first in ("bash", "verify", "verify_project"):
        for second in ("bash", "verify", "verify_project"):
            replay(args.binary.resolve(),args.output.resolve()/(first+"-"+second),first,second)
