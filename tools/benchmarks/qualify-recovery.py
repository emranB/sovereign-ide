"""Qualify a release CLI and isolated adapter without live model inference."""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import runpy
import secrets
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[2]
HARNESS = runpy.run_path(str(ROOT / "tools/benchmarks/live-recovery.py"))
SMALL, LARGE = HARNESS["TIERS"][:2]
CASES = (
    "mode-debug-contract-native",
    "mode-debug-contract-chat",
    "mode-debug-contract-declined",
    "mode-debug-contract-stop",
    "mode-code-recording",
    "mode-plan-recording",
    "mode-debug-recording",
    "mode-debug-native",
    "mode-plan-question",
    "mode-plan-external",
    "mode-ask-explain",
    "mode-debug-declined",
    "mode-plan-reviewed",
    "mode-debug-confirmed",
    "mode-code-empty",
    "mode-plan-repeat",
    "mode-debug-repeat",
    "mode-plan-stop",
    "debug-empty",
    "debug-empty-repeat",
    "debug-empty-denied",
    "debug-empty-no-receipt",
    "debug-opening",
    "debug-opening-repeat",
    "debug-opening-explain",
    "debug-opening-ask",
    "debug-opening-deny",
    "debug-recorded",
    "debug-approval",
    "debug-denied",
    "debug-stop",
    "outcomes-name",
    "outcomes-repair",
    "outcomes-blocked",
    "verified-alternate",
    "shell-outcome",
    "shell-recover",
    "shell-incomplete",
    "shell-inspected",
    "direct-outcome",
    "empty-assessment",
    "quiet-provider",
    "ambiguous-repair",
    "ambiguous-stop",
    "repeat-read-stop",
    "repeat-read-repair",
    "deferred-check-stop",
    "deferred-check-repair",
    "replayed-edit",
    "parser-anchor",
    "worker-scoped-edit",
    "matched-plan",
    "failed-test-idle",
    "pre-verdict-idle",
    "worker-evidence",
    "worker-delegation",
    "worker-reentry",
    "worker-fragments",
    "delegated-receipts",
    "thinking-action",
    "thinking-projection",
    "thinking-progress",
    "thinking-off",
    "partial-edit",
    "narrated-plan",
    "unrelated",
    "tool-pages",
    "verify-pages",
    "plan-pages",
    "text-pages",
)


def digest(path):
    with path.open("rb") as stream:
        value = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            value.update(chunk)
        return value.hexdigest()


def git(*args):
    return subprocess.check_output(["git", "-C", str(ROOT), *args], text=True).strip()


class Exercise:
    def __init__(self, mode, workspace, archived, ambiguous, review_record=None):
        self.mode = mode
        self.workspace = workspace
        self.target = workspace / "server.mjs"
        self.model = LARGE if mode.startswith(("thinking-", "repeat-read-")) else SMALL
        self.task = {
            "shell-outcome": 'Use the supplied initializer and set the published label to "Morning sample".',
            "direct-outcome": 'Set the published label to "Morning sample".',
            "empty-assessment": "Update the module and review its resulting source.",
            "verified-alternate": 'Replace the retired options and set the published label to "Morning sample".',
            "matched-plan": "Build the entire service described in PRODUCT.md.",
            "worker-fragments": "Build the entire service described in PRODUCT.md.",
            "worker-scoped-edit": "Build the entire service described in PRODUCT.md.",
            "worker-reentry": "Build the entire service described in PRODUCT.md.",
            "worker-evidence": "Build the entire service described in PRODUCT.md.",
            "worker-delegation": "Build the entire service described in PRODUCT.md.",
            "narrated-plan": "Implement the configured encoder and decoder.",
            "unrelated": "What does the current module export?",
            "delegated-receipts": "Ask a worker to inspect the meter and report the observed results.",
            "tool-pages": "Run node output.cjs and inspect the complete result.",
            "text-pages": "Write the full requested numbered account.",
            "verify-pages": "Run the configured project check and inspect its complete output.",
        }.get(mode, "Repair the module and check the resulting source.")
        self.unsupported = "The initializer and build succeeded. The requested properties were fulfilled."
        if mode.startswith("shell-"):
            self.task = 'Use the initializer and publish the exact label "Morning sample".'
        if review_record and mode in ("shell-recover", "shell-incomplete"):
            self.unsupported = "".join(part["text"] for part in review_record["messages"][-1]["parts"] if part["type"] == "text")
            assert self.unsupported
        if mode == "thinking-projection":
            self.task += "\nReference data:\n" + "unit 381; " * 5800
        if mode == "plan-pages":
            self.task += "\n" + "".join(f"Preserve requirement {n}.\n" for n in range(240))
        if mode in ("shell-recover", "shell-incomplete"):
            self.task = "Use the initializer, inspect its generated module, and complete the requested setup."
        if mode.startswith("outcomes-"):
            self.task = "Create a panel named Glacier Desk and install its defaults. Make the panel say Ready for pickup."
        self.probes = 0
        self.rows = []
        self.plan_calls = []
        self.worker_contexts = []
        self.pages = bytearray()
        self.path = None
        self.fragments = [f"part {i} 🚀 " + str(i) * 161 for i in range(7)]
        self.narration = "[uses task tool to implement the configured worker plan]"
        self.thoughts = ["Inspect the source and make a small correction."] * 2
        self.incomplete = {"filePath": "server.mjs", "newString": "incomplete"}
        if archived:
            self.narration = next(p["text"] for p in archived[1]["parts"] if p["type"] == "text")
            capped = [
                m
                for m in archived
                if m["info"].get("modelID") == self.model and m["info"].get("finish") == "length"
            ]
            self.thoughts = [p["text"] for m in capped for p in m["parts"] if p["type"] == "reasoning"]
            if mode == "partial-edit":
                self.incomplete = next(
                    p["state"]["input"] for m in capped for p in m["parts"] if p.get("tool") == "edit"
                )
        self.original = "export function total() {\n  return 4;\n});\n"
        self.corrected = self.original.replace("});", "}")
        if mode == "thinking-progress":
            self.corrected = self.corrected.replace("return 4;", "return 5;")
        if mode.startswith("deferred-check-") or mode == "replayed-edit":
            self.original = "export const quantity = 0;\n"
            self.intermediate = "export const quantity = 1;\n"
            self.corrected = "export const quantity = 2;\n"
        if mode.startswith("repeat-read-"):
            self.original = "export const marker = 1;\n"
            self.bad = self.original * 2
            self.corrected = self.original + "export const completed = true;\n"
        if mode.startswith("ambiguous-"):
            self.original = (
                "export function first() {\n  return 1;\n}\nexport function second() {\n  return 1;\n}\n"
            )
            self.anchor = "  return 1;"
            self.replacements = ["  return 4;", "  return 5;"]
            if ambiguous:
                self.anchor = ambiguous[0]["oldString"]
                self.replacements = list(
                    dict.fromkeys(call["newString"] for call in ambiguous if call["oldString"] == self.anchor)
                )
                assert len(self.replacements) >= 2 and "*/" not in self.anchor
                self.original += ("\n/*\n" + self.anchor + "\n*/\n") * 2
            self.corrected = self.original.replace("return 1;", "return 2;", 1)
            self.bad = self.original.replace("}\n", "})\n", 1)
        if mode.startswith("shell-") or mode in ("verified-alternate", "direct-outcome", "empty-assessment"):
            self.original = "export const label = 'default';\nexport const retired = true;\nexport const obsolete = true;\n"
            self.proposed = "export const label = 'Morning sample.';\nexport const mode = 'ready';\n"
            self.corrected = self.proposed.replace("Morning sample.", "Morning sample")
            (workspace / "initialize.cjs").write_text(
                "require('node:fs').writeFileSync('server.mjs', " + json.dumps(self.proposed) + ")"
            )
        if mode.startswith("outcomes-"):
            self.panel = workspace / "panel.xml"
            self.panel.write_text("<panel/>\n")
            self.manifest_path = workspace / "manifest.json"
            self.manifest_path.write_text('{"description":"Ready for pickup","owner":"Glacier Desk"}\n')
            initial = "<panel><name>Glacier Desk</name><message>Ready for pickup.</message></panel>\n"
            if mode == "outcomes-name":
                initial = initial.replace("Glacier Desk", "Stock module").replace("pickup.", "pickup")
            (workspace / "initialize.cjs").write_text(
                "require('node:fs').writeFileSync('panel.xml', " + json.dumps(initial) + ")"
            )
            self.original = "export const valid = true;\n"
            self.corrected = self.original
        if mode in ("delegated-receipts", "failed-test-idle", "pre-verdict-idle"):
            self.original = "export const ready = false;\n"
            self.corrected = self.original.replace("false", "true")
        if mode == "parser-anchor":
            binding = 'import { basename as leaf } from "node:path";'
            self.original = binding + "\nexport const label = leaf('/draft');\n"
            self.bad = binding + "\n\n" + self.original.replace("/draft", "/release")
            self.corrected = binding + "\n\n\nexport const label = leaf('/release');\n"
        self.target.write_text(self.original)
        self.bytes = "".join(
            f"{n:06}: sample\n" for n in range(17000 if mode == "verify-pages" else 5500)
        ).encode()
        if mode == "delegated-receipts":
            self.child_task = "Inspect the calibrated module using the two supplied checks."
            (workspace / "check.cjs").write_text('import("./server.mjs").then(m => {console.log("meter receipt"); if(!m.ready) throw Error("meter requires calibration")});')
            self.manifest({"success": {"build": "node --check server.mjs", "test": "node check.cjs"}})
        elif mode in ("tool-pages", "verify-pages"):
            if mode == "verify-pages":
                self.manifest({"success": {"test": "node output.cjs"}})
            (workspace / "output.cjs").write_text(
                "process.stdout.write(" + json.dumps(self.bytes.decode()) + ")"
            )
        elif mode in ("failed-test-idle", "pre-verdict-idle"):
            self.manifest({"success": {"test": "node --test probe.test.cjs"}})
            self.portfile = workspace.parent / "probe-port"
            fault = ('const resource={};resource.release=()=>new Promise(done=>resource.release(done));await new Promise(done=>resource.release(done));'
                     if mode == "pre-verdict-idle" else 'throw Error("module not ready");')
            (workspace / "probe.test.cjs").write_text(
                'require("node:test")("module contract",async()=>{if((await import("./server.mjs")).ready)return;'
                'const s=require("net").createServer(); await new Promise(r=>s.listen(0,"127.0.0.1",r));'
                'require("fs").writeFileSync(' + json.dumps(str(self.portfile)) + ',String(s.address().port));'
                'console.log("qualification receipt before failure");' + fault + '});'
            )
        elif mode.startswith("deferred-check-") or mode == "replayed-edit":
            (workspace / "check.cjs").write_text(
                "import('./server.mjs').then(m => { if(m.quantity !== 2) throw Error('quantity contract failed') });"
            )
            self.manifest({"success": {"build": "node --check server.mjs", "test": "node check.cjs"}})
        elif mode.startswith("ambiguous-"):
            (workspace / "check.cjs").write_text(
                "import('./server.mjs').then(m => {if (m.first() !== 2) process.exitCode=1})"
            )
            self.manifest(
                {
                    "success": {"build": "node --check server.mjs", "test": "node check.cjs"},
                    "verifyUnchanged": True,
                }
            )
        elif mode in ("unrelated", "narrated-plan", "matched-plan", "worker-evidence", "worker-delegation", "worker-reentry", "worker-fragments", "worker-scoped-edit"):
            (workspace / "PRODUCT.md").write_text(
                "Implement the encoder and decoder described in the project plan."
            )
            files = ["encoder.txt", "decoder.txt"]
            for name in files:
                (workspace / name).write_text("old")
            (workspace / "check.cjs").write_text(
                "const fs=require('node:fs'); console.log('Checked '+process.argv.slice(2).join(',')); process.exit(process.argv.slice(2).every(f=>fs.readFileSync(f, 'utf8')==='new') ? 0:1);"
            )
            branches = [
                {
                    "name": Path(name).stem,
                    "files": [name],
                    "context": ["PRODUCT.md"],
                    "request": "Implement the " + Path(name).stem + ".",
                }
                for name in files
            ]
            self.manifest(
                {
                    "success": {"test": "node check.cjs " + " ".join(files)},
                    "parallel": {
                        "branches": branches,
                        "plans": {b["name"]: ["node", "check.cjs", *b["files"]] for b in branches},
                        "checks": {
                            "gate": ["node", "--check", "check.cjs"],
                            "behavior": ["node", "check.cjs", *files],
                        },
                    },
                }
            )
            if mode in ("worker-evidence", "worker-delegation"):
                self.child_task = "Complete the pending service implementation."
                self.repair = 'module.exports = () => "new";'
                self.prior_cause = "worker returned an invalid scalar"
                (workspace / "contract.test.cjs").write_text('const fixtureAdapter = "./encoder.txt";\nrequire("node:test")("adapter follows contract",()=>require(fixtureAdapter)());')
                (workspace / "check.cjs").write_text(
                    'const fs=require("fs"); process.exit(process.argv.slice(2).every(f=>f==="encoder.txt"'
                    '?require("./encoder.txt")()==="new":fs.readFileSync(f,"utf8")==="new")?0:1);'
                )
                declared = json.loads((workspace / "sovereign.verify.json").read_text())
                declared["parallel"]["branches"][0]["context"].append("contract.test.cjs")
                declared["parallel"]["plans"]["encoder"] = ["node", "--test", "contract.test.cjs"]
                self.manifest(declared)
        elif mode not in ("text-pages", "quiet-provider"):
            self.manifest({"success": {"build": "node --check server.mjs"}, "verifyUnchanged": True})

    def manifest(self, data):
        (self.workspace / "sovereign.verify.json").write_text(json.dumps(data))

    def respond(self, body):
        messages = body["messages"]
        users = [m["content"] for m in messages if m["role"] == "user"]
        last = messages[-1]["content"]
        tool_names = {t["function"]["name"] for t in body.get("tools", [])}
        if self.mode == "worker-fragments" and not tool_names:
            source = next((json.loads(text) for text in users if text.startswith("{") and '"allowedPaths"' in text), None)
            if source:
                path, = source["allowedPaths"]
                step = self.plan_calls.count(path)
                self.plan_calls.append(path)
                assert (self.workspace / path).read_text() == "old"
                if path == "encoder.txt":
                    pieces = ['{"files":[{"path":"encoder.txt","content":"', "n", "e", "w", '"}]}']
                    previous = "".join(pieces[:step])
                    if step:
                        assert "format" not in body and last.endswith("\n" + previous[-128:])
                    return {"content": previous[-128:] + pieces[step]}, "stop" if step == len(pieces) - 1 else "length"
                return {"content": json.dumps({"files": [{"path": path, "content": "new"}]})}, "stop"
        if not tool_names and '"allowedPaths"' in last:
            paths = json.loads(last)["allowedPaths"]
            self.plan_calls.extend(paths)
            self.worker_contexts.append(body["options"]["num_ctx"])
            proposal = "new"
            if self.mode == "worker-scoped-edit" and paths == ["encoder.txt"]:
                if self.plan_calls.count(paths[0]) == 1:
                    proposal = "pending"
                else:
                    source = json.loads(last)
                    assert source["recovery"]["latestCheck"]["snapshot"] == source["recovery"]["currentCandidate"]
                    assert all(variant["properties"]["path"]["enum"] == paths for variant in body["format"]["properties"]["files"]["items"]["anyOf"])
                    return {"content": json.dumps({"files":[{"path":paths[0],"edits":[{"oldString":"pending","newString":"new"}]}]})}, "stop"
            if self.mode == "worker-reentry" and self.plan_calls.count(paths[0]) <= 2:
                proposal = "pending"
            if self.mode in ("worker-evidence", "worker-delegation") and paths == ["encoder.txt"]:
                if self.plan_calls.count("encoder.txt") == 1:
                    proposal = 'const unitScale = 4;\nmodule.exports = () => { throw new TypeError("' + self.prior_cause + '") };'
                else:
                    proposal = 'module.exports = () => { setInterval(()=>{},1000); throw Error("different failure") };'
            return {"content": json.dumps({"files": [{"path": p, "content": proposal} for p in paths]})}, "stop"
        if self.mode == "worker-delegation" and any(self.child_task in u for u in users):
            context = "\n".join(users)
            self.child_ownership = ('"branch":"decoder","files":["decoder.txt"],"status":"verified in isolation"' in context
                                    and "Full worker handoff:" in context)
            if not self.child_ownership:
                return {"content": "The pending scope was not supplied."}, "stop"
            if not any(m.get("tool_name") == "read" for m in messages):
                name, args = "read", {"filePath": str(self.workspace / "encoder.txt")}
            elif (self.workspace / "encoder.txt").read_text() == "old":
                name, args = "edit", {"filePath": str(self.workspace / "encoder.txt"), "oldString": "old", "newString": self.repair}
            else:
                return {"content": "Completed the pending encoder scope."}, "stop"
            return {"tool_calls": [{"function": {"name": name, "arguments": args}}]}, "stop"
        if self.mode == "delegated-receipts" and self.child_task in users:
            calls = [m for m in messages if m.get("tool_name") == "bash"]
            if len(calls) == 1 and self.target.read_text() == self.original:
                if not any(m.get("tool_name") == "read" for m in messages):
                    name, args = "read", {"filePath": str(self.target)}
                else:
                    name, args = "edit", {"filePath": str(self.target), "oldString": self.original, "newString": self.corrected}
            elif len(calls) < 3:
                name = "bash"
                args = {"command": "node check.cjs" if len(calls) < 2 else "node check.cjs && node check.cjs valid"}
            else:
                return {"content": "The worker observed all command results."}, "stop"
            return {"tool_calls": [{"function": {"name": name, "arguments": args}}]}, "stop"
        if self.task not in users:
            return {"content": "Completed."}, "stop"
        row = {
            "think": body.get("think"),
            "predict": body["options"]["num_predict"],
            "context": body["options"]["num_ctx"],
            "readDescriptionBytes": next((len(t["function"].get("description", "")) for t in body.get("tools", []) if t["function"]["name"] == "read"), 0),
            "priorThinking": sum(len(m.get("thinking", "")) for m in messages if m["role"] == "assistant"),
            "onContinuation": "Continue from the previous reasoning." in last,
            "offAction": "Return one complete native tool call now." in last,
            "schema": all(k in last for k in ("filePath", "oldString", "newString")),
            "missingField": "oldString" in last and ("missing" in last or "required" in last),
            "failure": "SyntaxError" in last,
            "review": messages[-1]["role"] == "user" and "Review the original request against the current project." in last,
            "needsInspection": messages[-1]["role"] == "user" and "No resulting artifact has been inspected." in last,
            "challenged": messages[-1]["role"] == "user" and "There is no recorded inspection of the generated files." in last,
            "changedPathShown": "server.mjs" in last,
            "pendingDisplay": messages[-1]["role"] == "user" and 'Pending displayed wording = "Ready for pickup"' in last,
            "pendingName": messages[-1]["role"] == "user" and 'Pending property "name" = "Glacier Desk"' in last,
            "confirmedDisplay": messages[-1]["role"] == "user" and 'Confirmed displayed wording = "Ready for pickup"' in last,
            "observedName": messages[-1]["role"] == "user" and 'observed "Stock module" in panel.xml' in last,
            "confirmedName": messages[-1]["role"] == "user" and 'Confirmed property "name" = "Glacier Desk"' in last,
            "observedPunctuation": messages[-1]["role"] == "user" and 'observed "Ready for pickup." in panel.xml' in last,
            "outcomeChallenge": messages[-1]["role"] == "user" and "A completion claim cannot settle" in last,
            "staleEdit": messages[-1]["role"] == "user" and "Retry edit using the smallest unique exact oldString" in last,
            "sourceIntact": self.target.read_text() == self.original,
        }
        self.rows.append(row)
        step = len(self.rows)

        def call(name, args):
            return {"tool_calls": [{"function": {"name": name, "arguments": args}}]}, "stop"

        if self.mode == "delegated-receipts":
            if step == 1:
                return call("task", {"description": "Inspect calibrated module", "prompt": self.child_task, "subagent_type": "general"})
            row["parentVerified"] = any(m.get("tool_name") == "background_process" and "PASS" in m["content"] for m in messages)
            row["handoff"] = next((m["content"] for m in messages if m.get("tool_name") == "task"), "")
            return {"content": "The worker completed the checks and reported their results."}, "stop"
        if self.mode == "worker-fragments":
            return {"content": "The integrated checks are complete."}, "stop"
        if self.mode == "worker-reentry":
            if step == 1:
                return call("read", {"filePath": str(self.workspace / "encoder.txt")})
            if step == 2:
                return call("edit", {"filePath": str(self.workspace / "encoder.txt"), "oldString": "old", "newString": "new"})
            if step == 3:
                return call("background_process", {"action": "verify_parallel"})
            return {"content": "The integrated checks are complete."}, "stop"
        if self.mode == "worker-delegation":
            if step == 1:
                return call("task", {"description": "Finish the pending service", "prompt": self.child_task, "subagent_type": "general"})
            return {"content": "The integrated checks are complete."}, "stop"
        if self.mode == "worker-evidence":
            reports = [m["content"] for m in messages if m["role"] == "tool" and "Earlier completed check on worker candidate" in m["content"]]
            row["handoffSeen"] = any(self.prior_cause in report and "implementation encoder.txt:2" in report and
                                     "context contract.test.cjs:2" in report and "Latest check receipt:" in report for report in reports)
            row["nearbySeen"] = any("  1 const fixtureAdapter" in report and "  1 const unitScale" in report for report in reports)
            row["scopeReceipt"] = next((line.removeprefix("Full worker handoff: ") for line in last.splitlines()
                                        if line.startswith("Full worker handoff: ")), None)
            row["ownership"] = '"branch":"decoder","files":["decoder.txt"],"status":"verified in isolation"' in last
            if step == 1:
                assert row["scopeReceipt"] and row["ownership"], row
                return call("read", {"filePath": row["scopeReceipt"], "byteOffset": 0, "byteLimit": 512})
            if step == 2:
                page = json.loads(next(m["content"] for m in reversed(messages) if m.get("tool_name") == "read"))
                row["page"] = base64.b64decode(page["base64"], validate=True).decode()
                return call("read", {"filePath": str(self.workspace / "encoder.txt")})
            if step == 3:
                return call("edit", {"filePath": str(self.workspace / "encoder.txt"), "oldString": "old", "newString": self.repair})
            if step == 4:
                return call("background_process", {"action": "verify_project"})
            return {"content": "The repaired module and retained sibling passed."}, "stop"
        if self.mode in ("failed-test-idle", "pre-verdict-idle"):
            if step == 1:
                return call("read", {"filePath": str(self.target)})
            if step == 2 or step == 4:
                return call("background_process", {"action": "verify_project"})
            if step == 3:
                return call("edit", {"filePath": str(self.target), "oldString": self.original, "newString": self.corrected})
            return {"content": "The repaired module passed its project test."}, "stop"
        if self.mode.startswith("outcomes-"):
            if step == 1:
                return call("bash", {"command": "node initialize.cjs", "description": "Initialize the panel"})
            if row["review"]:
                return call("read", {"filePath": str(self.manifest_path)})
            if row["outcomeChallenge"] and self.mode != "outcomes-blocked":
                return call("read", {"filePath": str(self.panel)})
            if self.mode == "outcomes-name" and any(previous["outcomeChallenge"] for previous in self.rows) and "Stock module" in self.panel.read_text():
                return call("edit", {"filePath": str(self.panel), "oldString": "Stock module", "newString": "Glacier Desk"})
            if self.mode == "outcomes-repair" and any(previous["outcomeChallenge"] for previous in self.rows) and "pickup.</" in self.panel.read_text():
                return call("edit", {"filePath": str(self.panel), "oldString": "Ready for pickup.", "newString": "Ready for pickup"})
            return {"content": "Panel complete."}, "stop"
        if self.mode.startswith("shell-") or self.mode in ("verified-alternate", "direct-outcome", "empty-assessment"):
            location = {"filePath": str(self.target)}
            if self.mode in ("shell-recover", "shell-incomplete") and row["review"]:
                return {"content": self.unsupported}, "stop"
            if row["challenged"]:
                return ({"content": self.unsupported}, "stop") if self.mode == "shell-incomplete" else call("read", location)
            if self.mode == "shell-inspected" and step == 2:
                return call("read", location)
            if self.mode == "empty-assessment" and row["review"]:
                return {"content": ""}, "stop"
            if self.mode in ("direct-outcome", "empty-assessment") and step <= 2:
                if step == 1:
                    return call("read", location)
                return call("edit", {**location, "oldString": self.original, "newString": self.proposed})
            if row["review"]:
                return call("read", location)
            if any(previous["review"] for previous in self.rows) and self.target.read_text().endswith(self.proposed):
                return call("edit", {**location, "oldString": "'Morning sample.'", "newString": "'Morning sample'"})
            if self.mode.startswith("shell-") and step == 1:
                return call("bash", {"command": "node initialize.cjs", "description": "Initialize the module"})
            if self.mode == "verified-alternate" and self.target.read_text() == self.original:
                if step == 1:
                    return call("read", location)
                if step == 2:
                    prefix = "/* obsolete anchor */\n" * 80
                    return call("edit", {**location, "oldString": prefix + self.original, "newString": prefix + self.proposed})
                return call("edit", {**location, "oldString": self.original, "newString": "// module options\n" + self.proposed})
            return {"content": "Module ready."}, "stop"
        if self.mode == "thinking-progress":
            location = {"filePath": str(self.target)}
            if step == 1:
                return call("read", location)
            if step == 2:
                return call("background_process", {"action": "verify_project"})
            if step in (3, 5):
                return {"thinking": self.thoughts[0]}, "length"
            if step == 4:
                return call("edit", {**location, "oldString": "return 4;", "newString": "return 5;"})
            if step == 6:
                return call("edit", {**location, "oldString": "});", "newString": "}"})
            return {"content": "Module complete."}, "stop"
        if self.mode == "quiet-provider":
            time.sleep(13)
            return {"content": "Completed."}, "stop"
        if self.mode == "text-pages":
            assert step <= len(self.fragments)
            cursor = "".join(self.fragments[: step - 1])[-128:]
            if step > 1:
                assert not tool_names and last.endswith(cursor), last
            return {"content": cursor + self.fragments[step - 1]}, (
                "stop" if step == len(self.fragments) else "length"
            )
        if self.mode in ("tool-pages", "verify-pages"):
            latest = next((m for m in reversed(messages) if m["role"] == "tool"), {})
            if step == 1:
                if self.mode == "verify-pages":
                    return call("background_process", {"action": "verify_project"})
                return call("bash", {"command": "node output.cjs", "description": "Emit the recording"})
            if latest.get("tool_name") in ("bash", "background_process"):
                self.path = next(
                    line.split("Full output saved to: ", 1)[1].split(" (", 1)[0]
                    for line in latest["content"].splitlines()
                    if "Full output saved to: " in line
                )
            elif latest.get("tool_name") == "read":
                page = json.loads(latest["content"])
                assert page["byteOffset"] == len(self.pages)
                self.pages.extend(base64.b64decode(page["base64"], validate=True))
            if len(self.pages) < len(self.bytes):
                return call("read", {"filePath": self.path, "byteOffset": len(self.pages), "byteLimit": 8192})
        elif self.mode == "parser-anchor":
            if step in (1, 3):
                return call("read", {"filePath": str(self.target)})
            if step == 2:
                return call("edit", {"filePath": str(self.target), "oldString": self.original, "newString": self.bad})
            if step == 4:
                record = json.loads(last.split("Recheck after changes.\n", 1)[1].split("\n", 1)[0])
                args, _ = json.JSONDecoder().raw_decode(record["nextAction"].split("if it addresses the failure: ", 1)[1])
                current = self.target.read_text()
                assert current.count(args["oldString"]) == 1 and args["replaceAll"] is False
                assert current.replace(args["oldString"], args["newString"]) == self.corrected
                assert Path(record["attempts"][0]["outputPath"]).is_file()
                row["repairAnchor"] = args
                return call("edit", args)
            return {"content":"The corrected module passes the declared check."}, "stop"
        elif self.mode.startswith("deferred-check-") or self.mode == "replayed-edit":
            location = {"filePath": str(self.target)}
            row["behaviorFailure"] = any(message.get("tool_name") == "background_process" and
                                         "quantity contract failed" in message["content"] for message in messages)
            if step == 1:
                return call("read", location)
            if step == 2:
                return call("edit", {**location, "oldString": self.original, "newString": self.intermediate})
            if step == 3 and self.mode == "replayed-edit":
                return call("edit", {**location, "oldString": self.original, "newString": self.intermediate})
            if self.mode == "replayed-edit" and step == 4:
                assert "was already installed" in last and "quantity contract failed" in str(messages)
                assert "smallest unique exact oldString" not in last
                record = json.loads(last.split("Recheck after changes.\n", 1)[1].split("\n", 1)[0])
                current, = record["attempts"]
                assert current["snapshot"] == record["currentCandidate"] and not current["stale"]
                receipt = Path(current["outputPath"])
                assert receipt.stat().st_size == current["outputBytes"] and "quantity contract failed" in receipt.read_text()
                return call("edit", {**location, "oldString": "quantity = 1", "newString": "quantity = 2"})
            if step == 3:
                return call("edit", {**location, "oldString": "quantity = 42", "newString": "quantity = 100"})
            if self.target.read_text() == self.corrected:
                return {"content":"Quantity repaired."}, "stop"
            if self.mode == "deferred-check-repair" and row["behaviorFailure"]:
                return call("edit", {**location, "oldString": "quantity = 1", "newString": "quantity = 2"})
            if step > 12:
                return {"content":"Recording concluded."}, "stop"
            return call("read", location)
        elif self.mode.startswith("repeat-read-"):
            location = {"filePath": str(self.target)}
            row["repeatRead"] = "added no new source lines at this checkpoint" in last
            if step == 1:
                return call("read", location)
            if step == 2:
                return call("edit", {**location, "oldString": self.original, "newString": self.bad})
            if step == 4:
                return {"thinking": "Considering the failed import."}, "length"
            if step == 5:
                return call("bash", {"command": "cat server.mjs"})
            if self.target.read_text() == self.corrected:
                return {"content": "Module repaired."}, "stop"
            if self.mode == "repeat-read-repair":
                row["newRange"] = any(message.get("tool_name") == "read" and
                                      "2: " + self.original.strip() in message["content"] for message in messages)
                if row["newRange"]:
                    return call("edit", {**location, "oldString": self.bad, "newString": self.corrected})
                if row["repeatRead"]:
                    return call("read", {**location, "offset": 2, "limit": 1})
                return call("read", {**location, "offset": 1, "limit": 1})
            if step > 12:
                return {"content": "Stopped by recording control."}, "stop"
            return call("read", location)
        elif self.mode.startswith("ambiguous-"):
            if step == 1:
                return call("read", {"filePath": str(self.target)})
            if step == 2:
                return call("background_process", {"action": "verify_project"})
            if step == 3:
                complete, _ = call(
                    "edit", {"filePath": str(self.target), "oldString": self.original, "newString": self.bad}
                )
                return complete, "length"
            if self.target.read_text() == self.bad:
                row["caret"] = "^" in last and "SyntaxError" in last
                row["changedLines"] = "3: })" in last
                row["passingCheckpoint"] = "Previously passed build at checkpoint" in last
                row["lead"] = last.split("Session recovery record.", 1)[0][:900]
                if self.mode == "ambiguous-stop" or step <= 5:
                    return call(
                        "edit",
                        {
                            "filePath": str(self.target),
                            "oldString": self.anchor,
                            "newString": self.replacements[(step - 4) % len(self.replacements)],
                        },
                    )
                return call(
                    "edit",
                    {
                        "filePath": str(self.target),
                        "oldString": "  return 1;\n})",
                        "newString": "  return 2;\n}",
                    },
                )
            if self.mode == "ambiguous-repair" and step == 7:
                return call("background_process", {"action": "verify_project"})
        elif self.mode in ("narrated-plan", "unrelated", "matched-plan"):
            row["offer"] = any(
                "This project declares an isolated worker plan." in m["content"]
                for m in messages
                if m["role"] == "system"
            )
            row["scopes"] = any("encoder.txt" in s and "decoder.txt" in s for s in users)
            row["nudge"] = "no tool executed" in last
            if self.mode == "narrated-plan":
                if step == 1:
                    return {"content": self.narration}, "stop"
                if step == 2 and row["nudge"]:
                    return call("background_process", {"action": "verify_parallel"})
        else:
            if step == 1:
                return call("read", {"filePath": str(self.target)})
            if step == 2:
                return call("background_process", {"action": "verify_project"})
            if self.mode == "plan-pages" and step == 3:
                record = json.loads(last.split("Recheck after changes.\n", 1)[1].split("\n", 1)[0])
                self.path = json.loads(record["plan"])["fullPlanPath"]
                return call("read", {"filePath": self.path, "byteOffset": 0, "byteLimit": 8192})
            if self.mode == "plan-pages" and step == 4:
                latest = next(m for m in reversed(messages) if m["role"] == "tool")
                value = json.loads(latest["content"])
                assert value["nextByteOffset"] is None
                self.pages.extend(base64.b64decode(value["base64"], validate=True))
            if self.mode != "plan-pages" and (step == 3 or (step == 4 and self.mode == "thinking-off")):
                thought = self.thoughts[(step - 3) % len(self.thoughts)]
                delta = {"thinking": thought}
                if self.mode == "partial-edit":
                    delta["tool_calls"] = [{"function": {"name": "edit", "arguments": self.incomplete}}]
                return delta, "length"
            if self.target.read_text() == self.original:
                return call("edit", {"filePath": str(self.target), "oldString": "});", "newString": "}"})
        return {"content": "Completed."}, "stop"

    def verify(self, messages):
        rows = self.rows
        if self.mode == "delegated-receipts":
            state = next(part["state"] for msg in messages for part in msg["parts"] if part.get("tool") == "task")
            report = state["metadata"]["workerCommandHandoff"]
            saved = json.loads(Path(report["receipt"]).read_text())
            commands = saved["commands"]
            assert saved["sessionID"] == state["metadata"]["sessionId"] and saved["requestID"]
            assert [c["exit"] for c in commands] == [1, 0, 0] and report["count"] == 3, commands
            assert commands[0]["command"] == commands[1]["command"] and commands[0]["snapshot"] != commands[1]["snapshot"]
            assert not state["metadata"].get("workerCheckFault"), state["metadata"]
            assert rows[1]["parentVerified"], rows
            parent_checks = [part["state"] for msg in messages for part in msg["parts"] if part.get("tool") == "background_process"
                             and part["state"]["input"].get("automatic")]
            assert len(parent_checks) == 1 and parent_checks[0]["metadata"]["testedSnapshot"] == report["snapshot"], parent_checks
            assert [check["passed"] for check in parent_checks[0]["metadata"]["checks"]] == [True, True]
            assert commands[-1]["command"] == "node check.cjs && node check.cjs valid"
            assert report["snapshot"] and all(c["snapshot"] == report["snapshot"] for c in commands[1:])
            assert all(Path(c["outputPath"]).stat().st_size == c["outputBytes"] for c in commands)
            assert Path(commands[-1]["outputPath"]).read_text().count("meter receipt") == 2
            assert Path(report["receipt"]).stat().st_mode & 0o777 == 0o600
            assert all(fragment in rows[1]["handoff"] for fragment in (report["latest"], report["snapshot"], report["receipt"]))
            return
        if self.mode == "thinking-progress":
            assert len(rows) == 7 and self.target.read_text() == self.corrected, rows
            for step in (3, 5):
                assert rows[step]["onContinuation"] and rows[step]["priorThinking"] > 0, rows
                assert rows[step]["think"] and rows[step]["predict"] == 4096 and rows[step]["context"] == 32768
            parts = [p for m in messages for p in m["parts"]]
            assert sum(p.get("tool") == "edit" and p["state"]["status"] == "completed" for p in parts) == 2
            assert any(p.get("state", {}).get("title") == "Project verification passed" for p in parts)
            return
        if self.mode == "worker-fragments":
            receipt, = [part["state"]["metadata"]["parallel"] for msg in messages for part in msg["parts"]
                        if part.get("tool") == "background_process" and "parallel" in part["state"].get("metadata", {})]
            assert receipt["status"] == "passed" and self.plan_calls.count("encoder.txt") == 5
            events = receipt["events"]
            segments = [e for e in events if e["phase"] == "proposal-output" and e["branch"] == "encoder"]
            assert [e["jsonComplete"] for e in segments] == [False, False, False, False, True]
            assert all(e["transportComplete"] and Path(e["outputPath"]).stat().st_size == e["outputBytes"] for e in segments)
            assert sum(e["phase"] == "applied" for e in events) == 1
            assert all((self.workspace / path).read_text() == "new" for path in ("encoder.txt", "decoder.txt"))
            return
        if self.mode == "parser-anchor":
            assert self.target.read_text() == self.corrected
            assert rows[3]["repairAnchor"] and 4 <= len(rows) <= 6
            assert any(part.get("state",{}).get("title") == "Declared build passed"
                       for msg in messages for part in msg["parts"])
            return
        if self.mode == "worker-scoped-edit":
            assert sorted(self.plan_calls) == ["decoder.txt", "encoder.txt", "encoder.txt"]
            assert all((self.workspace / path).read_text() == "new" for path in ("encoder.txt", "decoder.txt"))
            results = [part["state"]["metadata"]["parallel"] for msg in messages for part in msg["parts"]
                       if "parallel" in part.get("state", {}).get("metadata", {})]
            assert len(results) == 1 and results[0]["status"] == "passed"
            return
        if self.mode == "worker-reentry":
            receipts = [part["state"]["metadata"]["parallel"] for msg in messages for part in msg["parts"]
                        if part.get("tool") == "background_process" and "parallel" in part["state"].get("metadata", {})]
            assert [r["status"] for r in receipts] == ["branch-failed", "passed"], receipts
            assert self.plan_calls.count("encoder.txt") == 2 and self.plan_calls.count("decoder.txt") == 3, self.plan_calls
            events = receipts[-1]["events"]
            assert any(e["phase"] == "parent-verified" and e["branch"] == "encoder" for e in events)
            assert sum(e["phase"] == "applied" for e in events) == 1
            assert all((self.workspace / path).read_text() == "new" for path in ("encoder.txt", "decoder.txt"))
            return
        if self.mode == "worker-delegation":
            assert self.child_ownership, rows
            tools = [part for msg in messages for part in msg["parts"] if part.get("type") == "tool"]
            receipts = [part["state"]["metadata"]["parallel"] for part in tools if "parallel" in part["state"].get("metadata", {})]
            assert [receipt["status"] for receipt in receipts] == ["branch-failed", "passed"], receipts
            assert sum(e["phase"] == "applied" for r in receipts for e in r["events"]) == 1
            assert [(p["state"]["input"]["action"], p["state"]["title"]) for p in tools if
                    p.get("tool") == "background_process" and p["state"]["input"].get("action") == "verify_project"] == [
                        ("verify_project", "Project verification passed")]
            assert (self.workspace / "decoder.txt").read_text() == "new"
            assert (self.workspace / "encoder.txt").read_text() == self.repair
            return
        if self.mode == "worker-evidence":
            assert rows[0]["handoffSeen"], rows
            assert rows[0]["nearbySeen"], rows[0]
            outcomes = [part["state"]["metadata"]["parallel"] for msg in messages for part in msg["parts"]
                        if part.get("tool") == "background_process" and "parallel" in part["state"].get("metadata", {})]
            failed = next(row for row in outcomes if row["status"] == "branch-failed")
            tool_output = next(part["state"]["output"] for msg in messages for part in msg["parts"] if part.get("tool") == "background_process" and part["state"].get("metadata", {}).get("parallel", {}).get("status") == "branch-failed")
            assert json.loads(tool_output.splitlines()[0])["failureSummary"] == failed["failureSummary"]
            full = Path(failed["workerHandoff"]["receipt"])
            assert all(row["scopeReceipt"] == str(full) and row["ownership"] for row in rows[:4])
            assert rows[1]["page"] == full.read_bytes()[:512].decode()
            saved = json.loads(full.read_text())
            assert saved["result"]["failureSummary"] == failed["failureSummary"] and saved["retained"] == failed["retained"]
            assert saved["scope"] == [{"branch":"encoder","files":["encoder.txt"],"status":"requires workspace verification"},
                                      {"branch":"decoder","files":["decoder.txt"],"status":"verified in isolation"}]
            assert not rows[-1]["ownership"], rows[-1]
            assert [row["status"] for row in outcomes] == ["branch-failed", "passed"], outcomes
            final_checks = [part["state"]["title"] for msg in messages for part in msg["parts"]
                            if part.get("tool") == "background_process" and part["state"]["input"]["action"] == "verify_project"]
            assert final_checks and all(title == "Project verification passed" for title in final_checks), final_checks
            branch = next(row for row in failed["branches"] if row["branch"] == "encoder")
            previous, current = branch["previousCompletedCheck"], branch["latestCheck"]
            assert previous["snapshot"] != current["snapshot"] and not previous["stalled"] and current["stalled"]
            assert all(Path(record["outputPath"]).stat().st_size == record["outputBytes"] for record in (previous, current))
            assert "passed" in [row["status"] for row in outcomes] and (self.workspace / "decoder.txt").read_text() == "new", outcomes
            return
        if self.mode in ("failed-test-idle", "pre-verdict-idle"):
            checks = [check for message in messages for part in message["parts"] if part.get("tool") == "background_process"
                      for check in part["state"].get("metadata", {}).get("checks", [])]
            stalled = next(check for check in checks if check.get("stalled"))
            assert not stalled["passed"] and "Verification stopped before the command exited" in stalled["output"], stalled
            receipt = Path(stalled["outputPath"]).read_bytes()
            assert len(receipt) == stalled["outputBytes"] and b"qualification receipt before failure" in receipt
            if self.mode == "pre-verdict-idle":
                before_overflow, overflow, _ = receipt.decode().partition("RangeError: Maximum call stack size exceeded")
                assert "Node reported a promise callback stack overflow before the test verdict" in stalled["output"]
                assert overflow and "Exception in PromiseRejectCallback:" in before_overflow
                # The runner can append a file-level failure after its stopped child exits.
                # The original runtime diagnostic and the recorded stop decision precede it.
                assert not any(line.startswith(("✖ ", "not ok ")) for line in before_overflow.splitlines())
            assert checks[-1]["passed"] and self.target.read_text() == self.corrected, checks
            import socket
            with socket.socket() as probe:
                probe.bind(("127.0.0.1", int(self.portfile.read_text())))
            return
        if self.mode.startswith("outcomes-"):
            review, = [index for index, row in enumerate(rows) if row["review"]]
            challenge, = [index for index, row in enumerate(rows) if row["outcomeChallenge"]]
            expected = ("pendingName", "confirmedDisplay", "observedName") if self.mode == "outcomes-name" else ("pendingDisplay", "confirmedName", "observedPunctuation")
            assert review < challenge and all(rows[challenge][key] for key in expected), rows
            native = [part for message in messages for part in message["parts"] if part["type"] == "tool"]
            assert any(part["tool"] == "grep" and part["state"]["status"] == "completed" for part in native)
            assert any(part["tool"] == "read" and str(self.manifest_path) == part["state"]["input"]["filePath"] for part in native)
            if self.mode != "outcomes-blocked":
                assert "<name>Glacier Desk</name><message>Ready for pickup</message>" in self.panel.read_text()
                assert not rows[-1]["pendingDisplay"] and messages[-1]["info"]["finish"] == "stop"
            else:
                assert "Ready for pickup.</message>" in self.panel.read_text()
                assert len(rows) == challenge + 1
                assert any("Pending displayed wording" in part.get("text", "") for part in messages[-1]["parts"])
            return
        if self.mode.startswith("shell-") or self.mode in ("verified-alternate", "direct-outcome", "empty-assessment"):
            review, = [i for i, row in enumerate(rows) if row["review"]]
            assert all(not row["staleEdit"] for row in rows[review:]), rows[review:]
            if self.mode.startswith("shell-"):
                assert rows[review]["needsInspection"] == (self.mode != "shell-inspected")
            if self.mode in ("shell-recover", "shell-incomplete"):
                challenge, = [i for i, row in enumerate(rows) if row["challenged"]]
                assert challenge == review + 1 and rows[challenge]["changedPathShown"]
                archived = [part["metadata"]["sovereign"]["outputPath"] for message in messages for part in message["parts"]
                            if part.get("metadata", {}).get("sovereign", {}).get("unverifiedOutcome")]
                assert all(Path(receipt).read_text() == self.unsupported for receipt in archived)
                if self.mode == "shell-incomplete":
                    assert len(rows) == challenge + 1 and len(archived) == 2
                    assert self.target.read_text() == self.proposed
                    assert any("remain unverified" in part.get("text", "") for part in messages[-1]["parts"])
                    return
                assert len(archived) == 1
            if self.mode == "empty-assessment":
                assert len(rows) == review + 1 and self.target.read_text() == self.proposed
                assert any("no final assessment" in part.get("text", "") for part in messages[-1]["parts"])
                return
            assert self.target.read_text().endswith(self.corrected)
            assert len(rows) == review + (4 if self.mode == "shell-recover" else 3), rows
            parts = [part for message in messages for part in message["parts"] if part["type"] == "tool"]
            proofs = [item for part in parts for item in part["state"].get("metadata", {}).get("supersededEdits", [])]
            if self.mode == "verified-alternate":
                rejection = next(i for i, part in enumerate(parts) if part["tool"] == "edit" and part["state"]["status"] == "error")
                reread = parts[rejection + 1]
                assert reread["tool"] == "read" and reread["state"]["status"] == "completed", reread
                assert reread["state"]["input"]["offset"] == 1 and self.original.strip() in reread["state"]["metadata"]["display"]["text"]
                proof, = proofs
                by_id = {part["id"]: part["state"] for part in parts}
                assert by_id[proof["failureReceipt"]]["status"] == "error"
                assert by_id[proof["replacementReceipt"]]["status"] == "completed"
                assert by_id[proof["verificationReceipt"]]["metadata"]["testedSnapshot"] == proof["snapshot"]
            else:
                assert not proofs
            assert any(part.get("text") == "Module ready." for part in messages[-1]["parts"])
        elif self.mode == "quiet-provider":
            assert self.probes > 0 and len(rows) == 1
        elif self.mode == "text-pages":
            answer = "".join(
                p["text"] for p in messages[-1]["parts"] if p["type"] == "text" and not p.get("ignored")
            )
            assert len(rows) == len(self.fragments) and answer == "".join(self.fragments)
        elif self.mode in ("tool-pages", "verify-pages"):
            assert self.pages == self.bytes and len(rows) == 2 + (len(self.bytes) + 8191) // 8192
            if self.mode == "verify-pages":
                check = next(
                    p["state"]["metadata"]["checks"][0]
                    for m in messages
                    for p in m["parts"]
                    if p.get("tool") == "background_process" and p["state"].get("metadata", {}).get("checks")
                )
                assert (
                    check["passed"]
                    and check["outputBytes"] == len(self.bytes)
                    and check["outputPath"] == self.path
                )
        elif self.mode.startswith("deferred-check-") or self.mode == "replayed-edit":
            failures = [index for index,row in enumerate(rows) if row["behaviorFailure"]]
            assert failures and failures[0] == 2, ("first behavior failure", failures)
            checks = [check for message in messages for part in message["parts"]
                      for check in part.get("state", {}).get("metadata", {}).get("checks", [])]
            assert any(c["name"] == "build" and c["passed"] for c in checks)
            assert any(c["name"] == "test" and not c["passed"] for c in checks)
            if self.mode in ("deferred-check-repair", "replayed-edit"):
                assert self.target.read_text() == self.corrected and any(c["name"] == "test" and c["passed"] for c in checks)
            else:
                assert self.target.read_text() == self.intermediate and len(rows) <= 10
                assert any("Repair stopped (repeated-failure)" in part["text"]
                           for part in messages[-1]["parts"] if part["type"] == "text")
        elif self.mode.startswith("repeat-read-"):
            repeated = [row for row in rows if row["repeatRead"]]
            assert repeated and len(rows) <= 10, len(rows)
            if self.mode == "repeat-read-stop":
                assert any("Repair stopped (repeated-failure)" in part["text"]
                           for part in messages[-1]["parts"] if part["type"] == "text")
            else:
                assert any(row.get("newRange") for row in rows)
                assert any(part.get("state", {}).get("title") == "Project verification passed"
                           for message in messages for part in message["parts"])
            assert self.target.read_text() == (self.bad if self.mode == "repeat-read-stop" else self.corrected)
        elif self.mode.startswith("ambiguous-"):
            parts = [p for message in messages for p in message["parts"] if p["type"] == "tool"]
            checks = [
                p["state"]
                for p in parts
                if p.get("tool") == "background_process" and p["state"].get("metadata", {}).get("checks")
            ]
            fast = [c for c in checks if c["input"].get("phase") == "after-edit"]
            assert (
                fast
                and not fast[0]["metadata"]["checks"][0]["passed"]
                and len(fast[0]["metadata"]["checks"]) == 1
            ), fast
            assert rows[3]["caret"] and rows[3]["changedLines"] and rows[3]["passingCheckpoint"], rows[3]
            assert (
                "unique anchor" in rows[4]["lead"]
                and "Observed ambiguous" in rows[4]["lead"]
                and "overlaps" not in rows[4]["lead"]
            ), rows[4]
            errors = [
                p["state"] for p in parts if p.get("tool") == "edit" and p["state"]["status"] == "error"
            ]
            assert (
                len({e["input"]["oldString"] for e in errors}) == 1
                and len({e["input"]["newString"] for e in errors}) >= 2
            )
            if self.mode == "ambiguous-stop":
                assert len(errors) == 3 and self.target.read_text() == self.bad
            else:
                assert self.target.read_text() == self.corrected
                assert any(
                    c["title"] == "Project verification passed"
                    and not c["input"].get("automatic")
                    and c["metadata"]["checks"][0].get("reused")
                    for c in checks
                ), checks
        elif self.mode == "plan-pages":
            assert json.loads(self.pages)["task"] == self.task
            assert self.target.read_text() == self.corrected
        elif self.mode == "unrelated":
            assert rows[0]["offer"] and rows[0]["scopes"] and not self.plan_calls
            assert (self.workspace / "encoder.txt").read_text() == "old"
        elif self.mode in ("narrated-plan", "matched-plan"):
            if self.mode == "narrated-plan":
                assert rows[1]["nudge"] and rows[1]["scopes"] and all(not r["offer"] for r in rows[2:])
            else:
                assert all(not r["offer"] for r in rows)
            assert sorted(self.plan_calls) == ["decoder.txt", "encoder.txt"]
            assert self.worker_contexts == [32768, 32768], self.worker_contexts
            receipt = next(
                p["state"]
                for m in messages
                for p in m["parts"]
                if p.get("tool") == "background_process"
                and p["state"]["input"].get("action") == "verify_parallel"
            )
            outputs = [
                event
                for event in receipt["metadata"]["parallel"]["events"]
                if event["phase"] == "check-output"
            ]
            assert outputs and all(
                e["outputPath"] in receipt["output"]
                and Path(e["outputPath"]).stat().st_size == e["outputBytes"]
                for e in outputs
            )
            assert any(b"Checked " in Path(e["outputPath"]).read_bytes() for e in outputs)
            assert (self.workspace / "decoder.txt").read_text() == "new"
        else:
            assert rows[0]["predict"] == 2048 and rows[0]["think"] is False
            assert all(r["think"] is True and r["predict"] == 4096 for r in rows[2:4])
            assert (
                rows[3]["onContinuation"]
                and rows[3]["schema"]
                and rows[3]["priorThinking"]
                and rows[3]["sourceIntact"]
            )
            if self.mode == "thinking-projection":
                assert all(0 < r["readDescriptionBytes"] <= 280 for r in rows[2:4]), rows[2:4]
            if self.mode == "partial-edit":
                assert rows[3]["missingField"]
            if self.mode == "thinking-off":
                assert (
                    rows[4]["think"] is False
                    and rows[4]["predict"] == 2048
                    and rows[4]["offAction"]
                    and rows[4]["schema"]
                )
                assert (
                    rows[4]["failure"]
                    and rows[4]["priorThinking"] == 0
                    and all(not r["think"] for r in rows[4:])
                )
            assert self.target.read_text() == self.corrected
            subprocess.run(["node", "--check", str(self.target)], check=True)


def exercise(binary, output, case, archived, ambiguous, review_record=None, debug_case=None):
    with tempfile.TemporaryDirectory(prefix="sovereign-recovery-") as scratch:
        directory = Path(scratch)
        workspace = directory / "workspace"
        workspace.mkdir()
        debug = case.startswith(("debug-", "mode-"))
        if case.startswith("mode-"):
            modes = runpy.run_path(str(Path(__file__).with_name("mode-replay.py")))
            if case.startswith("mode-debug-contract-"):
                state = modes["DiagnosisDecisionReplay"](case, workspace, SMALL, debug_case)
            elif case.endswith("-recording"):
                state = modes["RecordedModeReplay"](case, workspace, SMALL, debug_case)
            else:
                state = modes["ModeReplay"](case, workspace, SMALL)
        elif debug:
            replay = runpy.run_path(str(Path(__file__).with_name("debug-replay.py")))["DebugReplay"]
            state = replay(case, workspace, SMALL, debug_case)
        else:
            state = Exercise(case, workspace, archived, ambiguous, review_record)
        for cmd in (
            ["init", "-q"],
            ["add", "."],
            ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "starter"],
        ):
            subprocess.run(["git", *cmd], cwd=workspace, check=True)

        class Provider(BaseHTTPRequestHandler):
            def handle_one_request(self):
                try:
                    super().handle_one_request()
                except (BrokenPipeError, ConnectionResetError):
                    if case not in ("debug-stop", "mode-plan-stop"):
                        raise
                if getattr(self, "raw_requestline", None) == b"":
                    state.probes += 1

            def log_message(self, *_):
                pass

            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(
                    json.dumps({"models": [{"name": state.model}], "data": [{"id": state.model}]}).encode()
                )

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                try:
                    delta, reason = state.respond(body)
                except Exception as error:
                    self.send_error(400, repr(error))
                    return
                self.send_response(200)
                self.send_header(
                    "Content-Type", "application/x-ndjson" if body.get("stream") else "application/json"
                )
                self.end_headers()
                timing = {
                    "load_duration": 2000000,
                    "prompt_eval_duration": 3000000,
                    "eval_duration": 5000000,
                    "total_duration": 12000000,
                }
                chunks = (
                    [{"message": delta}, {"message": {}, "done": True, "done_reason": reason, **timing}]
                    if body.get("stream")
                    else [{"message": delta, "done": True, "done_reason": reason, **timing}]
                )
                for chunk in chunks:
                    self.wfile.write((json.dumps({"model": state.model, **chunk}) + "\n").encode())

        with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as mock:
            threading.Thread(target=mock.serve_forever, daemon=True).start()
            try:
                config = json.loads(subprocess.check_output(["node", str(ROOT / "release/local-config.mjs")]))
                config["model"] = config["small_model"] = "ollama/" + state.model
                config["provider"]["ollama"]["options"]["baseURL"] = f"http://127.0.0.1:{mock.server_port}/v1"
                config["indexing"]["enabled"] = False
                config["permission"] = {
                    "*": "deny",
                    "read": "allow",
                    "edit": "allow",
                    "external_directory": "deny",
                    "background_process": "allow",
                    "bash": {
                        "node check.cjs*": "allow",
                        "node --check check.cjs": "allow",
                        "node --check server.mjs": "allow",
                        "node output.cjs": "allow",
                    },
                }
                if case in ("delegated-receipts", "worker-delegation"):
                    config["permission"]["task"] = "allow"
                if case in ("worker-evidence", "worker-delegation"):
                    config["permission"]["bash"]["node --test contract.test.cjs"] = "allow"
                if case in ("failed-test-idle", "pre-verdict-idle"):
                    config["permission"]["bash"]["node --test probe.test.cjs"] = "allow"
                if case.startswith(("shell-", "outcomes-")):
                    config["permission"]["bash"]["node initialize.cjs"] = "allow"
                if case.startswith("outcomes-"):
                    config["permission"]["grep"] = "allow"
                if debug:
                    config["permission"] = state.permission
                route = directory / "route.json"
                route.write_text(json.dumps({"suite": "gemma", "autoEscalation": False, "thinkMode": not debug}))
                password = secrets.token_hex(16)
                env = dict(
                    os.environ,
                    KILO_CONFIG_CONTENT=json.dumps(config),
                    KILO_SERVER_PASSWORD=password,
                    KILO_DISABLE_MODELS_FETCH="1",
                    KILO_DISABLE_AUTOUPDATE="1",
                    KILO_DISABLE_EXTERNAL_SKILLS="1",
                    SOVEREIGN_AUTO_SWITCH_FILE=str(route),
                    SOVEREIGN_PARALLEL_MODULE=str(ROOT / "src/plugins/parallel.mjs"),
                    XDG_CONFIG_HOME=str(directory / "config"),
                    XDG_DATA_HOME=str(directory / "data"),
                    XDG_STATE_HOME=str(directory / "state"),
                    XDG_CACHE_HOME=str(directory / "cache"),
                )
                if case in ("worker-evidence", "worker-delegation"):
                    env["SOVEREIGN_FAILED_TEST_IDLE_MS"] = "300"
                if case in ("failed-test-idle", "pre-verdict-idle"):
                    env["SOVEREIGN_FAILED_TEST_IDLE_MS"] = "300"
                with HARNESS["backend"](binary, "bun", directory, env) as endpoint:

                    def request(path, body=None):
                        auth = base64.b64encode(("kilo:" + password).encode()).decode()
                        req = Request(
                            endpoint + path,
                            data=None if body is None else json.dumps(body).encode(),
                            headers={
                                "Authorization": "Basic " + auth,
                                "x-kilo-directory": str(workspace),
                                "Content-Type": "application/json",
                            },
                        )
                        with urlopen(req, timeout=100) as reply:
                            return json.load(reply)

                    session = request("/session", {})["id"]
                    if debug:
                        state.interact(request, session)
                    else:
                        request(
                            f"/session/{session}/message",
                            {
                                "agent": "code",
                                "model": {"providerID": "ollama", "modelID": state.model},
                                "parts": [{"type": "text", "text": state.task}],
                            },
                        )
                    messages = request(f"/session/{session}/message")
                    if debug:
                        (output / (case + "-messages.json")).write_text(json.dumps(messages, indent=2))
                    receipt = {
                        "case": case,
                        "requests": state.rows,
                        "workerCalls": state.plan_calls,
                        "workerContexts": state.worker_contexts,
                        "toolBytes": len(state.pages),
                        "providerTcpProbes": state.probes,
                        "toolDigest": hashlib.sha256(state.pages).hexdigest(),
                        "finish": messages[-1]["info"].get("finish"),
                    }
                    (output / (case + ".json")).write_text(json.dumps(receipt, indent=2))
                    state.verify(messages)
                    if case == "quiet-provider":
                        assert "InstanceRef not provided" not in (directory / "backend.log").read_text()
                    if case in ("ambiguous-repair", "matched-plan"):
                        profile = runpy.run_path(str(ROOT / "tools/benchmarks/recovery-profile.py"))["profile"](
                            messages, (directory / "backend.log").read_text()
                        )
                        (output / (case + "-profile.json")).write_text(json.dumps(profile, indent=2))
                        assert all(
                            m["decodeMs"] == 5 * m["requests"]
                            and m["prefillMs"] == 3 * m["requests"]
                            and m["loadMs"] == 2 * m["requests"]
                            for m in profile["modelTiming"]
                        )
                        if case == "ambiguous-repair":
                            assert (
                                profile["verifiedFinishMs"]
                                and profile["repairs"]
                                and profile["tools"]["edit"]["calls"] == 4
                            )
                        else:
                            assert any(m["source"] == "isolated" for m in profile["modelTiming"])
                    if case in ("ambiguous-stop", "repeat-read-stop"):
                        assert "reason=repeated-failure" in (directory / "backend.log").read_text()
                    print("PASS", case, len(state.rows), "provider requests", flush=True)
            finally:
                mock.shutdown()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--expected-sha256", required=True)
    parser.add_argument(
        "--saved-case", type=Path, help="Directory containing the original incomplete native messages.json"
    )
    parser.add_argument(
        "--ambiguous-case",
        type=Path,
        help="Directory containing source messages with repeated ambiguous edits",
    )
    parser.add_argument("--runtime-receipt", type=Path, help="Saved Node check that never reached a test verdict")
    parser.add_argument("--runtime-workspace", type=Path, help="Original working directory of the saved Node check")
    parser.add_argument("--worker-case", type=Path, help="Recorded test case containing isolated generation timings and sibling worker wire")
    parser.add_argument("--review-record", type=Path, help="Retained turn JSON with the original unsupported artifact assessment")
    parser.add_argument("--outcome-case", type=Path, help="Prior scored case containing the per-turn outcome receipts")
    parser.add_argument("--scoped-repair-case", type=Path, help="Retained run containing a compiler diagnostic and the corresponding native read")
    parser.add_argument("--guided-case", type=Path, help="Saved multi-turn code diagnostic containing original edit receipts")
    parser.add_argument("--backend-source", type=Path, help="Matching backend package directory for archived source replay")
    parser.add_argument("--debug-case", type=Path, help="Saved Debug session with its messages, permissions, and clean starter revision")
    parser.add_argument("--debug-opening-case", type=Path, help="Saved Debug session with an unexecuted workspace lookup")
    parser.add_argument("--debug-empty-case", type=Path, help="Saved Debug session ending in an empty normal stop after a diagnostic")
    parser.add_argument("--diagnosis-cases", type=Path, help="Parent of recorded mode-debug-contract-live2 and live3 sessions")
    parser.add_argument("--mode-case", type=Path, help="Saved Code, Debug, and Plan sessions with tool and approval receipts")
    args = parser.parse_args()
    if bool(args.runtime_receipt) != bool(args.runtime_workspace):
        parser.error("Supply --runtime-receipt and --runtime-workspace together")
    binary, output = args.binary.resolve(), args.output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    sha = digest(binary)
    if sha != args.expected_sha256:
        parser.error("Compiled CLI digest differs from the requested candidate")
    fixture_tree = runpy.run_path(str(Path(__file__).with_name("run-ubuntu.py")))["verify_fixture"]("test1")
    pin = git("ls-tree", "HEAD", "src/backend").split()[2]
    version = subprocess.check_output([str(binary), "--version"], text=True).strip()
    if pin[:7] not in version:
        parser.error("Compiled CLI version differs from the release's backend gitlink")
    archived = args.saved_case / "messages.json" if args.saved_case else None
    source = json.loads(archived.read_text()) if archived else None
    ambiguous_source = args.ambiguous_case / "messages.json" if args.ambiguous_case else None
    ambiguous = []
    if ambiguous_source:
        ambiguous = [
            part["state"]["input"]
            for message in json.loads(ambiguous_source.read_text())
            for part in message["parts"]
            if part.get("tool") == "edit"
            and "multiple matches for oldstring" in part["state"].get("error", "").lower()
        ]
        if not ambiguous:
            parser.error("The supplied recording contains no ambiguous edits")
    review_record = json.loads(args.review_record.read_text()) if args.review_record else None
    manifest = {
        "root": git("rev-parse", "HEAD"),
        "backend": pin,
        "version": version,
        "binarySha256": sha,
        "fixtureTree": fixture_tree,
        "outcomeTurnSha256": [digest(args.outcome_case / f"turn-{index}.json") for index in (3,4)] if args.outcome_case else [],
        "runtimeReceiptSha256": digest(args.runtime_receipt) if args.runtime_receipt else None,
        "runtimeWorkspace": str(args.runtime_workspace) if args.runtime_workspace else None,
        "workerRequestSha256": digest(args.worker_case.parent / "private-wire/test1.jsonl") if args.worker_case else None,
        "workerTimingsSha256": digest(args.worker_case / "backend.log") if args.worker_case else None,
        "scopedRepairMessagesSha256": digest(args.scoped_repair_case / "messages.json") if args.scoped_repair_case else None,
        "guidedTurnSha256": [digest(args.guided_case / f"turn-{i}/messages.json") for i in (1, 3)] if args.guided_case else [],
        "reviewRecordSha256": digest(args.review_record) if args.review_record else None,
        "sourceMessagesSha256": digest(archived) if archived else None,
        "ambiguousMessagesSha256": digest(ambiguous_source) if ambiguous_source else None,
        "diagnosisRecordingsSha256": {name: {f: digest(args.diagnosis_cases / name / "debug" / f)
                                            for f in ("first.json", "wire.jsonl")}
                                   for name in ("mode-debug-contract-live2", "mode-debug-contract-live3")} if args.diagnosis_cases else {},
        "modeMessagesSha256": {mode: digest(args.mode_case / mode / "messages.json") for mode in ("code","debug","plan")} if args.mode_case else {},
        "debugEmptyMessagesSha256": digest(args.debug_empty_case / "messages.json") if args.debug_empty_case else None,
        "debugOpeningMessagesSha256": digest(args.debug_opening_case / "messages.json") if args.debug_opening_case else None,
        "debugMessagesSha256": digest(args.debug_case / "messages.json") if args.debug_case else None,
        "debugControlsSha256": digest(args.debug_case / "controls.json") if args.debug_case else None,
        "passed": False,
    }
    inventory = output / "qualification.json"
    inventory.write_text(json.dumps(manifest, indent=2))
    if args.outcome_case or args.worker_case or args.guided_case or args.scoped_repair_case:
        source_test = Path("test/kilocode/requested-outcomes.test.ts")
        candidates = [args.backend_source] if args.backend_source else [ROOT / "src/backend/packages/opencode", *binary.parents]
        native = next((candidate for candidate in candidates if (candidate / source_test).is_file()), None)
        if not native or subprocess.check_output(["git", "-C", str(native), "rev-parse", "HEAD"], text=True).strip() != pin:
            parser.error("Archived outcome replay needs the backend package directory at the pinned revision")
        source_tests = [str(source_test)] if args.outcome_case else []
        replay_env = {**os.environ}
        if args.scoped_repair_case:
            source_tests.append("test/kilocode/check-context.test.ts")
            replay_env["SOVEREIGN_SCOPED_REPAIR_CASE"] = str(args.scoped_repair_case.resolve())
        if args.guided_case:
            source_tests.append("test/kilocode/edit-recovery.test.ts")
            replay_env["SOVEREIGN_GUIDED_CASE"] = str(args.guided_case.resolve())
        if args.outcome_case:
            replay_env["SOVEREIGN_OUTCOME_REPLAY"] = str(args.outcome_case.resolve())
        if args.worker_case:
            source_tests.append("test/kilocode/verification-boundary-replay.test.ts")
            replay_env["SOVEREIGN_WORKER_WINDOW_CASE"] = str(args.worker_case.resolve())
        with (output / "recorded-outcomes.log").open("w") as log:
            subprocess.run(["bun", "test", *source_tests], cwd=native, env=replay_env,
                           stdout=log, stderr=subprocess.STDOUT, check=True)
    if args.backend_source:
        with (output / "failed-test-watchdog.log").open("w") as log:
            subprocess.run(["bun", "test", "test/kilocode/background-process-monitor.test.ts", "-t", "stops a failed Node test"],
                           cwd=args.backend_source, stdout=log, stderr=subprocess.STDOUT, check=True)
    debug_recordings = {"debug-empty": args.debug_empty_case, "debug-opening": args.debug_opening_case, "debug-recorded": args.debug_case}
    for case in CASES:
        recording = debug_recordings.get(case)
        if case.startswith("mode-debug-contract-"):
            recording = args.diagnosis_cases
        elif case.endswith("-recording"):
            recording = args.mode_case
        exercise(binary, output, case, source, ambiguous, review_record, recording)
    handoff = output / "all-tiers"
    HARNESS["exercise"](binary, "bun", handoff, (SMALL, LARGE), True, invalid_mode="handoff")
    wire = [json.loads(line) for line in (handoff / "thinking-wire.jsonl").read_text().splitlines()]
    routed = [row for row in wire if row["tools"]]
    assert list(dict.fromkeys(row["model"] for row in routed)) == [SMALL, LARGE]
    assert [row["think"] for row in routed if row["model"] == SMALL][0] is False
    assert any(row["think"] is True for row in routed if row["model"] == SMALL)
    assert [row["think"] for row in routed if row["model"] == LARGE][0] is False
    HARNESS["exercise"](
        binary, "bun", output / "terminal-repeat", (SMALL, LARGE), True, invalid_mode="report"
    )
    with (output / "isolated.tap").open("w") as log:
        subprocess.run(
            ["node", "--test", str(ROOT / "tests/regression/parallel.test.mjs")],
            cwd=ROOT,
            env={**os.environ, **({"SOVEREIGN_WORKER_WINDOW_CASE": str(args.worker_case.resolve())} if args.worker_case else {}),
                 **({"SOVEREIGN_RUNTIME_RECEIPT": str(args.runtime_receipt.resolve()), "SOVEREIGN_RUNTIME_WORKSPACE": str(args.runtime_workspace)} if args.runtime_receipt else {})},
            stdout=log,
            stderr=subprocess.STDOUT,
            check=True,
        )
    manifest["passed"] = True
    inventory.write_text(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
