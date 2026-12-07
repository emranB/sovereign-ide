"""Replay actual child mutations and assert what the parent provider receives after return and reset."""
import argparse
import base64
import json
import os
from pathlib import Path
import runpy
import secrets
import sqlite3
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[2]
NATIVE = runpy.run_path(str(ROOT / "tools/benchmarks/live-recovery.py"))
SMALL, LARGE = NATIVE["TIERS"][:2]
TASK = "Repair the verified implementation, retaining the work of both delegated sessions."


def load_case(case):
    db = sqlite3.connect(f"file:{next(case.rglob('*.db'))}?mode=ro", uri=True)
    batches = []
    for sid, in db.execute("select id from session where parent_id is not null order by time_created"):
        events = []
        for data, in db.execute("select data from part where session_id=? order by time_created,rowid", (sid,)):
            part = json.loads(data)
            if part.get("tool") == "edit":
                state = part["state"]
                events.append((state["input"],state["status"],state.get("error","")))
        if events: batches.append(events)
    db.close()
    assert len(batches)==2
    basename=Path(batches[-1][0][0]["filePath"]).name
    initial=subprocess.check_output(["git","show","HEAD:"+basename],cwd=case/"workspace").decode()
    return basename,initial,batches


def replay(binary, out, case, promote):
    name,initial,batches=load_case(case)
    ws=out/"workspace"
    ws.mkdir(parents=True)
    target=ws/name
    target.write_text(initial)
    (ws/"check.cjs").write_text("if(require('fs').readFileSync("+json.dumps(name)+",'utf8')!=='verified'){console.error('source still needs repair');process.exit(1)}")
    command="node check.cjs"
    (ws/"sovereign.verify.json").write_text(json.dumps({"success":{"test":command},"verifyUnchanged":True}))
    for args in (["init","-q"],["add","."],["-c","user.name=Test","-c","user.email=t@localhost","commit","-qm","initial"]):
        subprocess.run(["git",*args],cwd=ws,check=True)
    tiers=[SMALL,LARGE] if promote else [SMALL]
    prompts=["Attempt worker change A.","Attempt worker change B."]
    sequence=[0,0]
    parent=[]
    wire=out/"requests.jsonl"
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
            worker=next((i for i,t in enumerate(prompts) if t in texts),None)
            feedback=next((t for t in reversed(texts) if "Session recovery record." in t),"")
            record=json.JSONDecoder().raw_decode(feedback.split("Session recovery record.",1)[1].split(chr(10),1)[1])[0] if feedback else None
            delta={"content":"Work reported."}
            def call(tool, args):
                return {"tool_calls":[{"type":"function","function":{"name":tool,"arguments":args}}]}
            if "edit" in tools and worker is not None:
                n=sequence[worker];sequence[worker]+=1
                events=batches[worker]
                if n < len(events)*2 and n%2==0:
                    delta=call("read",{"filePath":str(target)})
                elif n < len(events)*2:
                    delta=call("edit",dict(events[n//2][0],filePath=str(target)))
                elif worker==1 and n==len(events)*2:
                    delta=call("write",{"filePath":str(target),"content":target.read_text()})
            elif "edit" in tools and TASK in texts:
                n=len(parent)+1
                parent.append({"step":n,"model":tag,"record":record,"messages":b["messages"]})
                with wire.open("a") as stream:stream.write(json.dumps(parent[-1])+chr(10))
                if n in (1,2):
                    delta=call("task",{"description":"Inspect source","prompt":prompts[n-1],"subagent_type":"general"})
                elif n==3:
                    delta=call("background_process",{"action":"verify_project"})
                elif n==4:
                    self.send_response(413);self.send_header("Content-Type","application/json");self.end_headers()
                    self.wfile.write(json.dumps({"error":{"message":"request exceeds the available context size","code":"context_length_exceeded"}}).encode())
                    return
                elif n==5:
                    delta=call("read",{"filePath":str(target)})
                elif n==6:
                    delta=call("write",{"filePath":str(target),"content":"verified"})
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
    route=out/"routing";route.write_text(json.dumps({"suite":"gemma","autoEscalation":promote}))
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
        actual={}
        for idx,task in enumerate(task_parts):
            child=task["state"]["metadata"]["sessionId"]
            events=[p for m in req("/session/"+child+"/message") for p in m["parts"] if p.get("tool")=="edit"]
            assert [(p["state"]["status"],p["state"].get("error","")) for p in events]==[(s,e) for _,s,e in batches[idx]]
            actual[child]=events
        assert len(actual)==2 and target.read_text()=="verified"
        assert any(p.get("state",{}).get("title")=="Project verification passed" for m in messages for p in m["parts"])
    server.shutdown()
    expected=next(iter(actual.values()))[0]["state"]["error"]
    applied_ids={e["id"] for events in actual.values() for e in events if e["state"]["status"]=="completed"}
    for request in parent[2:6]:
        rec=request["record"]
        assert rec and name in rec["acceptedEdits"] and len(rec["editResults"])<=8
        records=rec["editResults"]
        assert set(row["sessionID"] for row in records)==set(actual)
        applied=[r for r in records if r["outcome"]=="applied"]
        assert {r["receiptID"] for r in applied}==applied_ids
        assert sum(r["count"] for r in records if r["outcome"]=="rejected")==sum(s=="error" for group in batches for _,s,_ in group)
        assert len(applied)==2 and len({r["checkpoint"] for r in applied})==2 and all(r["checkpoint"] for r in applied),applied
        assert sum(r["count"] for r in records if r["outcome"]=="unchanged")==1,records
        assert any(r["detail"]==expected for r in records)
        assert all(r["requestID"] and r["model"]==SMALL and r["receiptID"] for r in records)
        assert len(set(r["key"] for r in records))==len(records)
    assert parent[4]["model"]==(LARGE if promote else SMALL)
    assert not any(m["role"]=="tool" for m in parent[4]["messages"])
    print(out.name,"passed",len(parent),"parent requests;",sum(map(len,batches)),"saved child attempts and one unchanged write",flush=True)


if __name__=="__main__":
    a=argparse.ArgumentParser(description=__doc__)
    a.add_argument("binary",type=Path);a.add_argument("case",type=Path);a.add_argument("output",type=Path)
    args=a.parse_args()
    for promote in (False,True):
        replay(args.binary.resolve(),args.output.resolve()/("handoff" if promote else "same"),args.case.resolve(),promote)
