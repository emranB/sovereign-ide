"""Replay edit and worker failures through a packaged Kilo server and inspect provider requests."""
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
SMALL = "gemma4:e4b-it-q4_K_M"
LARGE = "gemma4:26b-a4b-it-qat"
TASK = "Complete the verified change and preserve other edits."
WORK = "Inspect the target and correct its contents."


def replay(binary, output, promote, overflow=False, worker_mode="claim", protected=None, repeat=False, rule_only=False, invalid_output=None, repeat_edits=None, budget_case=None, standalone_tool=False):
    output.mkdir(parents=True)
    workspace = output / "workspace"
    workspace.mkdir()
    target = workspace / (repeat_edits[0] if repeat_edits else "target.txt")
    target.write_text("starter")
    marker = workspace / "marker.txt"
    marker.write_text("initial")
    verify = "node check.cjs"
    (workspace / "check.cjs").write_text("if(require('fs').readFileSync('target.txt','utf8') !== 'ready'){console.error('target still starter');process.exit(1)}")
    if not standalone_tool:
        (workspace / "sovereign.verify.json").write_text(json.dumps({"success":{"build":"node --check check.cjs","test":verify},"verifyUnchanged":True}))
    if repeat_edits:
        original = repeat_edits[1]
        target.write_text(original)
        (workspace / "check.cjs").write_text(
            "if(require('fs').readFileSync(" + json.dumps(target.name) + ", 'utf8')!=='ready'){" +
            "console.error('Error: observed failure at " + target.name + ":1:1');process.exit(1)}")
    if protected:
        protected_name, original, attempts = protected
        (workspace / protected_name).write_text(original)
    for cmd in (["init","-q"],["add","."],["-c","user.name=Fixture","-c","user.email=test@example.invalid","commit","-qm","starter"]):
        subprocess.run(["git",*cmd],cwd=workspace,check=True)
    model = budget_case["original"]["model"] if budget_case else SMALL
    task_text = "List tracked background processes in this workspace." if standalone_tool else budget_case["task"] if budget_case else TASK
    tiers = [model,LARGE] if promote else [model]
    count = {"parent":0,"worker":0,"nested":0}
    wire = []

    class Provider(BaseHTTPRequestHandler):
        def log_message(self,*_):
            pass

        def do_GET(self):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps({"models":[{"name":t} for t in tiers],"data":[{"id":t} for t in tiers]}).encode())

        def do_POST(self):
            body=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            names={t["function"]["name"] for t in body.get("tools",[])}
            msgs=body["messages"]
            texts=[m.get("content","") for m in msgs if m["role"]=="user"]
            role="nested" if "Inspect a nested target." in texts else "worker" if WORK in texts else "parent" if task_text in texts else ""
            delta={"content":"Done."}
            finish="stop"
            def call(name,args):
                return {"tool_calls":[{"index":0,"id":f"call_{role}_{count.get(role,0)}","type":"function","function":{"name":name,"arguments":args}}]}
            if role and "write" in names:
                count[role]+=1
                n=count[role]
                tag=body["model"]
                feedback=next((t for t in reversed(texts) if isinstance(t,str) and "Session recovery record." in t),"")
                record=json.JSONDecoder().raw_decode(feedback.split("Session recovery record.",1)[1].split(chr(10),1)[1])[0] if feedback else None
                wire.append({"role":role,"n":n,"model":tag,"record":record,"messages":msgs,"available":sorted(names),"notice":feedback.split("Session recovery record.",1)[0]})
                with (output/"requests.jsonl").open("a") as fp:
                    fp.write(json.dumps(wire[-1])+chr(10))
                if standalone_tool:
                    if n == 1:
                        delta = call("background_process", {})
                    elif n == 2:
                        delta = {"content": "Done."}
                    elif n == 3:
                        delta = call("background_process", {"action": "list"})
                elif budget_case:
                    options=body["options"]
                    saved=budget_case["original"]
                    size=lambda value:len(json.dumps(value,ensure_ascii=False,separators=(",",":")).encode())
                    estimated=round((size(msgs)+size(body["tools"]))/budget_case["bytes_per_token"])
                    measure={"step":n,"inputEstimate":estimated,"toolsBytes":size(body["tools"]),
                             "messagesBytes":size(msgs),"num_ctx":options["num_ctx"],"num_predict":options["num_predict"]}
                    with (output/"sizes.jsonl").open("a") as fp:
                        fp.write(json.dumps(measure)+chr(10))
                    assert options["num_ctx"]==saved["options"]["num_ctx"] and options["num_predict"]==saved["options"]["num_predict"]
                    assert estimated+options["num_predict"]<=options["num_ctx"],measure
                    assert {"read","edit","task","background_process","bash"}<=names and task_text in texts
                    if n in (3,4):
                        self.send_response(413)
                        self.send_header("Content-Type","application/json")
                        self.end_headers()
                        self.wfile.write(json.dumps({"error":{"message":"request exceeds the available context size","code":"context_length_exceeded"}}).encode())
                        return
                    if n==1:
                        delta=call("write",{"filePath":str(marker),"content":"accepted"})
                    elif n==2:
                        delta=call("background_process",{"action":"verify_project"})
                    elif n==5:
                        delta=call("read",{"filePath":str(target)})
                    elif n==6:
                        delta=call("edit",{"filePath":str(target),"oldString":"starter","newString":"ready"})
                elif repeat_edits and role=="parent":
                    if n==1:
                        delta=call("write",{"filePath":str(marker),"content":"accepted"})
                    elif n==2:
                        delta=call("background_process",{"action":"verify_project"})
                    elif n<=4 or (promote and tag==SMALL):
                        delta=call("edit",dict(repeat_edits[2],filePath=str(target)))
                    elif target.read_text()!="ready":
                        delta=call("write",{"filePath":str(target),"content":"ready"})
                elif invalid_output and role=="parent":
                    if n==1:
                        delta=call("write",{"filePath":str(marker),"content":"accepted"})
                    elif n==2:
                        delta=call("background_process",{"action":"verify_project"})
                    elif n in (3,4):
                        delta=call("edit",dict(invalid_output[n-3],filePath=str(target)))
                        if n==4: finish="length"
                    elif n in (5,6) or repeat:
                        delta={"content":"The work is complete."}
                    elif n==7:
                        delta=call("read",{"filePath":str(target)})
                    elif n==8:
                        delta=call("edit",{"filePath":str(target),"oldString":"starter","newString":"ready"})
                elif protected and role=="parent":
                    if n==1:
                        delta=call("background_process",{"action":"verify_project"})
                    elif n in (2,3,4) or repeat:
                        delta=call("edit",attempts[min(n-2,2)])
                    elif n==5:
                        delta=call("read",{"filePath":str(target)})
                    elif n==6:
                        delta=call("edit",{"filePath":str(target),"oldString":"starter","newString":"ready"})
                elif overflow and role=="parent" and n==7:
                    self.send_response(400)
                    self.send_header("Content-Type","application/json")
                    self.end_headers()
                    self.wfile.write(json.dumps({"error":{"message":"This model's maximum context length is 32768 tokens. Your messages resulted in 50000 tokens.","code":"context_length_exceeded"}}).encode())
                    return
                elif role=="worker" and worker_mode=="nested" and n==1:
                    assert "task" in names
                    delta=call("task",{"description":"Check nested target","prompt":"Inspect a nested target.","subagent_type":"general"})
                elif role in ("worker","nested"):
                    if n==1:
                        delta=call("edit",{"filePath":str(target),"newString":"ready"})
                    elif n==2:
                        delta=call("edit",{"filePath":str(target),"oldString":"absent worker anchor","newString":"ready"})
                    else:
                        if worker_mode=="error":
                            self.send_response(400)
                            self.send_header("Content-Type","application/json")
                            self.end_headers()
                            self.wfile.write(json.dumps({"error":{"message":"Worker provider rejected the final response","type":"invalid_request_error"}}).encode())
                            return
                        delta={"content":"" if worker_mode=="empty" else "All edits succeeded."}
                elif n==1:
                    delta=call("write",{"filePath":str(marker),"content":"accepted"})
                elif n==2:
                    delta=call("background_process",{"action":"verify_project"})
                elif n==3:
                    delta=call("task",{"description":"Inspect target","prompt":WORK,"subagent_type":"general"})
                elif n==4:
                    delta=call("write",{"filePath":str(marker),"content":"accepted"})
                elif n==5:
                    delta=call("edit",{"filePath":str(target),"oldString":"prefix starter","newString":"prefix ready"})
                elif n==6:
                    delta=call("read",{"filePath":str(target)})
                elif target.read_text()!="ready":
                    if promote and tag==SMALL:
                        delta=call("edit",{"filePath":str(target),"oldString":"prefix starter","newString":"prefix ready"})
                    else:
                        delta=call("edit",{"filePath":str(target),"oldString":"starter","newString":"ready"})
            self.send_response(200)
            self.send_header("Content-Type","application/x-ndjson")
            self.end_headers()
            for chunk in ({"message":delta},{"message":{},"done":True,"done_reason":finish,**({"prompt_eval_count":estimated,"eval_count":60} if budget_case and role and "write" in names else {})}):
                self.wfile.write((json.dumps({"model":body["model"],**chunk})+chr(10)).encode())

    server=ThreadingHTTPServer(("127.0.0.1",0),Provider)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    cfg=json.loads(subprocess.check_output(["node",str(ROOT/"release/local-config.mjs")]))
    cfg["provider"]["ollama"]["options"]["baseURL"]=f"http://127.0.0.1:{server.server_port}/v1"
    cfg["indexing"]["enabled"]=False
    if worker_mode=="nested":
        cfg["subagent_depth"]=2
    if budget_case:
        opts=budget_case["original"]["options"]
        cfg["provider"]["ollama"]["models"]={model:{"name":model,"tool_call":True,"limit":{"context":opts["num_ctx"],"output":opts["num_predict"]}}}
        cfg["model"]=cfg["small_model"]="ollama/"+model
        for agent in cfg.get("agent",{}).values(): agent["model"]="ollama/"+model
    cfg["permission"]={"*":"deny","edit":"allow","read":"allow","task":"allow","background_process":"allow","bash":{"*":"deny",verify:"allow","node --check check.cjs":"allow"}}
    if budget_case:
        cfg["permission"].update(glob="allow",grep="allow",todowrite="allow",semantic_search="allow")
    if protected:
        cfg["immutable_inputs"]={} if rule_only else {protected_name:hashlib.sha256(original.encode()).hexdigest()}
        cfg["permission"]["edit"]={"*":"deny","*target.txt":"allow","*"+protected_name:"deny" if rule_only else "allow"}
    routing=output/"routing.json"
    routing.write_text(json.dumps({"suite":"gemma","autoEscalation":promote}))
    secret=secrets.token_hex(16)
    env=dict(os.environ,KILO_CONFIG_CONTENT=json.dumps(cfg),KILO_SERVER_PASSWORD=secret,KILO_DISABLE_MODELS_FETCH="1",
             KILO_DISABLE_AUTOUPDATE="1",SOVEREIGN_AUTO_SWITCH_FILE=str(routing),XDG_CONFIG_HOME=str(output/"config"),
             XDG_STATE_HOME=str(output/"state"),XDG_DATA_HOME=str(output/"data"))
    with runpy.run_path(str(ROOT/"tools/benchmarks/live-recovery.py"))["backend"](binary,"bun",output,env) as url:
        def req(path,body=None):
            headers={"Authorization":"Basic "+base64.b64encode(("kilo:"+secret).encode()).decode(),
                     "Content-Type":"application/json","x-kilo-directory":str(workspace)}
            with urlopen(Request(url+path,None if body is None else json.dumps(body).encode(),headers),timeout=120) as response:
                return json.load(response)
        sid=req("/session",{})["id"]
        req("/session/"+sid+"/message",{"agent":"code","model":{"providerID":"ollama","modelID":model},
            "parts":[{"type":"text","text":task_text}]})
        messages=req("/session/"+sid+"/message")
        (output/"messages.json").write_text(json.dumps(messages))
    server.shutdown()
    parts=[p for m in messages for p in m["parts"] if p["type"]=="tool"]
    if standalone_tool:
        calls = [part["state"] for part in parts if part.get("tool") == "background_process"]
        assert len(calls) == 2 and calls[0]["status"] == "error" and "action" in calls[0]["error"], calls
        assert calls[1]["status"] == "completed" and calls[1]["input"]["action"] == "list", calls
        assert "did not execute" in json.dumps(wire[2]["messages"])
        assert len(wire) == 4, len(wire)
        print("Standalone Code recovered after invalid background process arguments", flush=True)
        return
    if budget_case:
        assert target.read_text()=="ready" and marker.read_text()=="accepted"
        assert any(p["state"].get("title")=="Project verification passed" for p in parts)
        data=[json.loads(l) for l in (output/"sizes.jsonl").read_text().splitlines()]
        assert data[0]["toolsBytes"]<sum(len(json.dumps(t)) for t in budget_case["original"]["tools"])/2
        assert data[4]["toolsBytes"]<data[0]["toolsBytes"],data
        assert (output/"backend.log").read_text().count("sovereign context recovery")>=2
        for r in wire[3:5]:
            assert r["record"] and "marker.txt" in r["record"]["acceptedEdits"]
            assert any(not a["passed"] and a["snapshot"] for a in r["record"]["attempts"])
        print("Budgeted native coding requests passed",[(d["step"],d["inputEstimate"],d["num_predict"]) for d in data],flush=True)
        return
    if repeat_edits:
        assert target.read_text()=="ready" and any(p["state"].get("title")=="Project verification passed" for p in parts)
        notices=[]
        for row in wire[4:]:
            if not any(e["count"]>=2 for e in (row["record"] or {}).get("editResults",[])):
                continue
            if any(e["path"]==target.name and e["outcome"]=="applied" for e in row["record"]["editResults"]):
                continue
            message=next(m["content"] for m in reversed(row["messages"]) if m["role"]=="user" and "Session recovery record." in m["content"])
            assert message==row["messages"][-1]["content"] and message.startswith("Repeated attempt detected\n"),message[:250]
            head=message.split("Session recovery record.",1)[0]
            assert target.name in head and "Could not find oldString" in head and row["record"]["currentCandidate"] in head,head
            assert head.index("Read ")<head.index("Observed edit") and head.count("Repeated attempt detected")==1,head
            assert ("apply_patch" in head)==("apply_patch" in row["available"]),head
            assert len(head)<800 and "marker.txt" in row["record"]["acceptedEdits"]
            notices.append(row["model"])
        assert SMALL in notices and (LARGE in notices)==promote,notices
        print(output.name,"passed",len(wire),"requests with first-line notices",notices,flush=True)
        return
    if invalid_output:
        assert {r["model"] for r in wire}=={SMALL}
        invalid=[p["state"] for p in parts if p.get("tool")=="edit" and p["state"]["status"]=="error"]
        assert len(invalid)==2 and "oldString" in invalid[-1]["error"] and "missing" in invalid[-1]["error"]
        assert any(m["info"].get("finish")=="length" for m in messages)
        for row in wire[4:7]:
            record=row["record"]
            assert record and "marker.txt" in record["acceptedEdits"]
            assert any(not a["passed"] and a["snapshot"] for a in record["attempts"])
            assert any(e["error"]==invalid[-1]["error"] for e in record["invalidToolAttempts"])
        retry=wire[5]["record"]
        assert "output limit" in retry["nextAction"] and "No subsequent tool action" in retry["nextAction"]
        assert "different permitted action" in retry["nextAction"] and "small complete edit" in retry["nextAction"]
        assert wire[6]["notice"].startswith("Repeated attempt detected\n")
        warning=wire[6]["record"]
        assert "Repeated attempt at the same checkpoint" in warning["nextAction"] and warning["interruptedAttempts"][-1]["count"]==2
        log=(output/"backend.log").read_text()
        if repeat:
            assert "reason=repeated-failure" in log and len(wire)==7,len(wire)
        else:
            assert target.read_text()=="ready" and any(p["state"].get("title")=="Project verification passed" for p in parts)
        print(output.name,"passed",len(wire),"requests",flush=True)
        return
    if protected:
        assert (workspace/protected_name).read_text()==original
        edits=[p["state"] for p in parts if p.get("tool")=="edit"]
        assert len(edits)>=3 and [e["status"] for e in edits[:3]]==["error"]*3,edits
        assert all("Could not find oldString" in e["error"] for e in edits[:2]),edits[:2]
        assert "rule which prevents" in edits[2]["error"],edits[2]
        assert wire[4]["n"]==5 and wire[4]["model"]==SMALL
        if not rule_only:
            assert "declared immutable input" in wire[2]["record"]["nextAction"] and "Leave it unchanged" in wire[2]["record"]["nextAction"]
        assert wire[4]["notice"].startswith("Repeated attempt detected\nLeave ") and protected_name in wire[4]["notice"],wire[4]["notice"]
        record=wire[4]["record"]
        assert "Leave the denied target unchanged" in record["nextAction"] and "permitted implementation file" in record["nextAction"]
        assert record["currentCandidate"] and any(not a["passed"] and not a["stale"] for a in record["attempts"])
        assert "Could not find oldString" in json.dumps(record["editResults"]) and "rule which prevents" in json.dumps(record["editResults"])
        assert all(e["outcome"]=="rejected" for e in record["editResults"])
        log=(output/"backend.log").read_text()
        if repeat:
            assert "reason=repeated-failure" in log and target.read_text()=="starter" and len(wire)<=8,len(wire)
        else:
            assert any(p["state"].get("title")=="Project verification passed" for p in parts) and target.read_text()=="ready",len(wire)
        print(output.name,"passed",len(wire),"requests",flush=True)
        return
    assert marker.read_text()=="accepted" and target.read_text()=="ready",count
    assert any(p["state"].get("title")=="Project verification passed" for p in parts),count
    worker=[r for r in wire if r["role"]==("nested" if worker_mode=="nested" else "worker")]
    for row in worker[1:]:
        assert "oldString" in json.dumps(row["messages"]) and "is missing" in json.dumps(row["messages"])
        if row["n"]==3:
            assert any("Could not find oldString" in e["detail"] for e in row["record"]["editResults"])
    task=next(p["state"] for p in parts if p.get("tool")=="task")
    result=task.get("output",task.get("error",""))
    assert "oldString" in result and "rejected" in result,result
    if worker_mode=="claim":
        assert "All edits succeeded" in result and "rejected:" in result
    if worker_mode=="empty":
        assert "without a text report" in result or task["status"]=="error",result
    if worker_mode=="error":
        assert task["status"]=="error" and "Worker provider rejected" in result,result
    if worker_mode=="nested":
        assert count["nested"] and "task" in result and "oldString" in result
    parent=[r for r in wire if r["role"]=="parent"]
    for row in parent[3:]:
        assert "oldString" in json.dumps(row["messages"]) and row["record"] and "rejected" in json.dumps(row["record"]["workerFindings"]),row["n"]
    for row in parent[5:]:
        record=row["record"]
        assert record and record["acceptedEdits"].count("marker.txt")==1,row["n"]
        assert any(r["outcome"]=="unchanged" and r["path"]=="marker.txt" for r in record["editResults"]),row["n"]
        assert any(r["outcome"]=="rejected" and "Could not find oldString" in r["detail"] for r in record["editResults"]),row["n"]
        assert "rejected" in json.dumps(record["workerFindings"]),row["n"]
        applied = [e for e in record["editResults"] if e["outcome"]=="applied"]
        assert sum(e["count"] for e in applied if e["path"]=="marker.txt")==1
        rejected = next(e for e in record["editResults"] if e["outcome"]=="rejected" and e["sessionID"]==sid)
        expected_count = min(3,max(1,row["n"]-6)) if promote and not overflow else 1
        assert rejected["count"]==expected_count,(row["n"],rejected)
        assert any(t in record["nextAction"].lower() for t in ("read","current","check"))
        assert all(a["stale"]==(a["snapshot"]!=record["currentCandidate"]) for a in record["attempts"])

        assert any(a["passed"] and a["snapshot"] for a in record["attempts"]) and any(not a["passed"] and a["snapshot"] for a in record["attempts"]),row["n"]
    assert any("starter" in str(r["record"].get("latestReads")) for r in parent[6:] if r["record"])
    assert (any(r["model"]==LARGE for r in parent))==promote
    if overflow:
        promoted = next(r for r in parent if r["model"]==LARGE)
        assert "previous context exceeded" in promoted["record"]["nextAction"].lower()
        assert not any(m["role"]=="tool" for m in promoted["messages"]), "control did not use fresh context"
    print(output.name,count,[r["model"] for r in parent],flush=True)


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary",type=Path)
    parser.add_argument("output",type=Path)
    parser.add_argument("--protected",action="store_true",help="Run two governed edit denial controls")
    parser.add_argument("--saved-case",type=Path,help="Use the original three edit calls and immutable input from a local case")
    parser.add_argument("--invalid-output",action="store_true",help="Replay a truncated invalid edit followed by no useful tool action")
    parser.add_argument("--invalid-case",type=Path,help="Use the last two rejected edit payloads from a saved run")
    parser.add_argument("--repeat-edit",action="store_true",help="Verify the first line on repeated exact replacements")
    parser.add_argument("--repeat-case",type=Path,help="Replay the final rejected replacement on the saved local file")
    parser.add_argument("--context-case",type=Path,help="Calibrate a native context reset replay from a local case and its capture")
    parser.add_argument("--standalone-tool",action="store_true",help="Replay malformed background-process arguments without a project manifest")
    args=parser.parse_args()
    if args.standalone_tool:
        replay(args.binary.resolve(), args.output.resolve(), False, standalone_tool=True)
        raise SystemExit(0)
    if args.context_case:
        saved=args.context_case
        capture=next((saved.parent/"private-wire").glob("*.jsonl"))
        body=next(r["generation"] for r in map(json.loads,capture.read_text().splitlines()) if r.get("generation",{}).get("tools"))
        msgs=json.loads((saved/"messages.json").read_text())
        usage=next(m["info"]["tokens"] for m in msgs if m["info"]["role"]=="assistant" and m["info"]["tokens"]["input"]>0)
        used=usage["input"]+usage["cache"]["read"]
        size=sum(len(json.dumps(body[key],ensure_ascii=False,separators=(",",":")).encode()) for key in ("tools","messages"))
        config={"original":body,"bytes_per_token":size/used,"task":next(m["content"] for m in body["messages"] if m["role"]=="user")}
        replay(args.binary.resolve(),args.output.resolve(),False,budget_case=config)
        raise SystemExit(0)
    if args.repeat_edit or args.repeat_case:
        payload=("code.txt","starter",{"oldString":"absent anchor","newString":"updated"})
        if args.repeat_case:
            messages=json.loads((args.repeat_case/"messages.json").read_text())
            edit=next(p["state"]["input"] for m in reversed(messages) for p in reversed(m["parts"])
                      if p.get("tool")=="edit" and p["state"]["status"]=="error")
            name=Path(edit["filePath"]).name
            payload=(name,(args.repeat_case/"workspace"/name).read_text(),edit)
        for promote in (False,True):
            replay(args.binary.resolve(),args.output.resolve()/("promotion" if promote else "same"),promote,repeat_edits=payload)
        raise SystemExit(0)
    if args.invalid_output or args.invalid_case:
        calls=[{"oldString":"missing anchor","newString":"ready"},{"newString":"ready"}]
        if args.invalid_case:
            messages=json.loads((args.invalid_case/"messages.json").read_text())
            calls=[p["state"]["input"] for m in messages for p in m["parts"]
                   if p.get("tool")=="edit" and p["state"]["status"]=="error"][-2:]
        for repeat in (False,True):
            replay(args.binary.resolve(),args.output.resolve()/("repeat" if repeat else "correct"),False,
                   invalid_output=calls,repeat=repeat)
        raise SystemExit(0)
    if args.protected or args.saved_case:
        name="contract.md"
        original="Implement the documented contract."
        attempts=[{"filePath":name,"oldString":v,"newString":"Replaced."} for v in ("absent", "1: "+original,original)]
        if args.saved_case:
            messages=json.loads((args.saved_case/"messages.json").read_text())
            attempts=[p["state"]["input"] for m in messages for p in m["parts"] if p.get("tool")=="edit"][:3]
            name=attempts[-1]["filePath"]
            assert Path(name).name==name
            original=(args.saved_case/"workspace"/name).read_text()
        for repeat in (False,True):
            replay(args.binary.resolve(),args.output.resolve()/("repeated" if repeat else "redirect"),False,
                   protected=(name,original,attempts),repeat=repeat)
        replay(args.binary.resolve(),args.output.resolve()/"configured-denial",False,
               protected=(name,original,attempts),rule_only=True)
        raise SystemExit(0)
    for promoted in (False,True):
        replay(args.binary.resolve(),args.output.resolve()/("promotion" if promoted else "same-model"),promoted)
    replay(args.binary.resolve(),args.output.resolve()/"overflow-promotion",True,True)
    for mode in ("empty","error","nested"):
        replay(args.binary.resolve(),args.output.resolve()/("worker-"+mode),False,worker_mode=mode)
