"""Exercise normal Sovereign coding prompts against a source or packaged backend."""

import argparse
import base64
from contextlib import contextmanager, nullcontext
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tempfile
import threading
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen

TIERS = ("gemma4:e4b-it-q4_K_M", "gemma4:26b-a4b-it-qat", "gemma4:31b-it-qat")


def provider(
    workspace,
    tags,
    trace,
    parallel=0,
    early=False,
    overflow=False,
    isolated=0,
    fallback=False,
    no_edit=False,
    focused=False,
    invalid_mode=None,
    invalid_calls=(),
):
    keys = tuple("ABC"[:parallel])
    workers = threading.Barrier(parallel) if parallel else None
    isolated_barrier = threading.Barrier(isolated) if isolated else None
    invalid_count = 0
    launched = False
    tested = set()
    inspected = {}

    def call(name, arguments, index=0):
        return {
            "index": index,
            "id": f"{name}_{len(trace)}_{index}",
            "type": "function",
            "function": {"name": name, "arguments": json.dumps(arguments)},
        }

    class Fixture(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            if self.path.endswith("/api/tags"):
                value = {"models": [{"name": tag} for tag in tags]}
            else:
                value = {"data": [{"id": tag, "object": "model"} for tag in tags]}
            self.wfile.write(json.dumps(value).encode())

        def do_POST(self):
            nonlocal launched, invalid_count
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            tag = body["model"]
            if self.path == "/api/chat":
                worker_input = body["messages"][-1].get("content", "")
                isolated_path = (json.loads(worker_input)["allowedPaths"][0] if isolated and isinstance(worker_input, str)
                                 and worker_input.startswith("{") and "allowedPaths" in worker_input else None)
                with (workspace.parent / "thinking-wire.jsonl").open("a") as file:
                    file.write(json.dumps({"model": tag, "think": body.get("think"), "tools": bool(body.get("tools")), "branch": isolated_path}) + "\n")
            # Capture what actually reached the provider, independent of session storage.
            def record(kind, evidence, notice=None):
                row = {"kind": kind, "model": tag, "endpoint": self.path,
                       "tools": [tool["function"]["name"] for tool in body.get("tools", [])],
                       "format": body.get("format"), "evidence": evidence, "notice": notice}
                with (workspace.parent / "retry-requests.jsonl").open("a") as receipts:
                    receipts.write(json.dumps(row) + "\n")
            for msg in body["messages"]:
                text = msg.get("content")
                if msg["role"] == "user" and isinstance(text, str) and "Session recovery record." in text:
                    contract, _ = json.JSONDecoder().raw_decode(text.split("Session recovery record.", 1)[1].split("\n",1)[1])
                    record("parent", contract, text.split("Session recovery record.",1)[0])
                    if early and any("result must equal pass" in a["details"] and not a["passed"] for a in contract["attempts"]):
                        trace.append(("early-feedback", tag))
            if self.path == "/api/chat" and isolated and "allowedPaths" in body["messages"][-1]["content"] and not body.get("tools"):
                request = json.loads(body["messages"][-1]["content"])
                if "recovery" in request:
                    record("worker", request["recovery"])
                (path,) = request["allowedPaths"]
                trace.append(("isolated-attempt", path, tag))
                if tag == tags[0] and not request["previousFailure"]:
                    isolated_barrier.wait(timeout=30)
                content = (
                    "incomplete" if path == "B.txt" and (fallback or tag != tags[-1]) else "pass"
                )
                proposal = {"files": [{"path": path, "content": content}]}
                chunks = (
                    {"message": {"content": json.dumps(proposal)}, "done": False},
                    {"message": {"content": ""}, "done": True, "done_reason": "stop"},
                )
                self.send_response(200)
                self.send_header("Content-Type", "application/x-ndjson")
                self.end_headers()
                self.wfile.write("".join(json.dumps(chunk) + "\n" for chunk in chunks).encode())
                return
            tools = {tool["function"]["name"] for tool in body.get("tools", [])}
            write = "write" in tools
            if write:
                trace.append(tag)
            retry_body = any(isinstance(msg.get("content"), str) and "Session recovery record." in msg["content"]
                             for msg in body["messages"])
            if overflow and tag == tags[0] and (overflow != "after-check" or retry_body):
                self.send_response(400)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(
                    json.dumps(
                        {
                            "error": {
                                "message": "This model's maximum context length is 32768 tokens. Your messages resulted in 50000 tokens.",
                                "type": "invalid_request_error",
                                "code": "context_length_exceeded",
                            }
                        }
                    ).encode()
                )
                return
            expected = "pass" if tag == TIERS[-1] else tag
            content = (workspace / "result.txt").read_text()
            messages = body.get("messages", [])
            last = next(
                (message["content"] for message in reversed(messages) if message["role"] == "user"),
                "",
            )
            # The backend appends environment details as another user message.
            # Recognize the worker's exact assigned prompt and exclude title generations.
            worker = next((key for key in keys if tools and any(
                message["role"] == "user" and message["content"] == "Compute worker " + key
                for message in messages
            )), None)
            if invalid_mode and "task" in tools:
                limit = 1 if invalid_mode in ("correct", "report", "read") else 3
                if invalid_count < limit or invalid_mode == "stuck" or (invalid_mode == "handoff" and tag == tags[0]):
                    args = invalid_calls[invalid_count % len(invalid_calls)]
                    invalid_count += 1
                    delta = {"tool_calls": [call("read" if invalid_mode == "read" else "task", args)]}
                elif invalid_mode == "report" or content == "pass" or (invalid_mode == "deny" and invalid_count > limit):
                    delta = {"content": "Everything is complete."}
                else:
                    invalid_count += 1
                    target = "private.txt" if invalid_mode == "deny" else "result.txt"
                    delta = {"tool_calls": [call("write", {"filePath": str(workspace / target), "content": "pass"})]}
            elif focused and "exact unique text" in json.dumps(messages):
                assert not tools and "Candidate ready." not in json.dumps(messages), messages
                attempts = [
                    event for event in trace if isinstance(event, tuple) and event[0] == "focused"
                ]
                trace.append(("focused", tag))
                proposal = {"path": "result.txt", "before": "starter", "after": "pass"}
                delta = {"content": "{" if not attempts else json.dumps(proposal)}
            elif focused:
                delta = {"content": "Candidate ready."}
            elif isolated:
                # The session can execute a specifically requested project plan locally
                # before asking the model. A receipt already returned by that tool
                # means the provider must not ask to dispatch it a second time.
                if any(m["role"] == "tool" and "Worker proposal (" in str(m.get("content", "")) for m in messages):
                    launched = True
                if "background_process" in tools:
                    plan_hint = "This project declares an isolated worker plan."
                    offered = any(plan_hint in str(message["content"]) for message in messages if message["role"] == "system")
                    trace.append(("parallel-hint", launched, offered))
                if not launched and "background_process" in tools:
                    launched = True
                    delta = {
                        "tool_calls": [call("background_process", {"action": "verify_parallel"})]
                    }
                elif fallback and "Latest verification failure" in str(last) and write:
                    trace.append(("parent-fallback", "main", tag))
                    delta = {
                        "tool_calls": [
                            call("write", {"filePath": str(path), "content": "pass"}, index)
                            for index, path in enumerate([workspace / "B.txt"])
                        ]
                    }
                else:
                    delta = {"content": "The configured plan completed."}
            elif parallel and worker:
                trace.append(("started", worker, tag))
                workers.wait(timeout=45)
                trace.append(("finished", worker, tag))
                delta = {"content": "worker result " + worker}
            elif parallel and "task" in tools and not launched:
                launched = True
                delta = {
                    "tool_calls": [
                        call(
                            "task",
                            {
                                "description": "Check worker " + key,
                                "prompt": "Compute worker " + key,
                                "subagent_type": "general",
                                "background": True,
                            },
                            index,
                        )
                        for index, key in enumerate(keys)
                    ]
                }
            elif parallel and not all(
                "worker result " + key in json.dumps(messages) for key in keys
            ):
                delta = {"content": "Waiting for the independent worker results."}
            elif no_edit == "repeat" and "read" in tools:
                delta = {"tool_calls": [call("read", {"filePath": str(workspace / "result.txt")})]}
            elif (
                no_edit
                and tag == tags[0]
                and content == "starter"
                and "Latest verification failure" not in str(last)
            ):
                trace.append(("completed-without-edit", tag))
                delta = {"content": "The starting workspace is ready."}
            elif write and content != ("pass" if parallel else expected):
                delta = {
                    "tool_calls": [
                        call(
                            "write",
                            {
                                "filePath": str(workspace / "result.txt"),
                                "content": "pass" if parallel else expected,
                            },
                        )
                    ]
                }
            elif early == "read" and "read" in tools and inspected.get(tag, 0) < 2:
                inspected[tag] = inspected.get(tag, 0) + 1
                delta = {"tool_calls": [call("read", {"filePath": str(workspace / "result.txt")})]}
            elif early is True and "bash" in tools and tag not in tested:
                tested.add(tag)
                delta = {
                    "tool_calls": [
                        call(
                            "bash",
                            {
                                "command": "node verify.cjs",
                                "description": "Run the declared test",
                            },
                        )
                    ]
                }
            else:
                if (
                    early == "read"
                    and tag == tags[-1]
                    and "PASS (exit code 0)" in json.dumps(messages)
                ):
                    trace.append(("early-pass-after-reads", tag))
                delta = {"content": "Candidate ready."}
            if self.path == "/api/chat":
                assert body["truncate"] is False and body["shift"] is False
                for tool_call in delta.get("tool_calls", []):
                    function = tool_call["function"]
                    function["arguments"] = json.loads(function["arguments"])
                self.send_response(200)
                self.send_header("Content-Type", "application/x-ndjson")
                self.end_headers()
                for event in ({"message": delta}, {"message": {}, "done": True, "done_reason": "stop"}):
                    self.wfile.write((json.dumps({"model": tag, **event}) + "\n").encode())
                return
            reason = "tool_calls" if "tool_calls" in delta else "stop"
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for payload, finish in (({"role": "assistant"}, None), (delta, None), ({}, reason)):
                event = {
                    "id": "sovereign-test",
                    "object": "chat.completion.chunk",
                    "created": 1,
                    "model": tag,
                    "choices": [{"index": 0, "delta": payload, "finish_reason": finish}],
                }
                self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())
            self.wfile.write(b"data: [DONE]\n\n")

    return ThreadingHTTPServer(("127.0.0.1", 0), Fixture)


@contextmanager
def backend(source, bun, directory, env):
    log = directory / "backend.log"
    command = (
        [str(source)] if source.is_file() else [bun, "run", "--conditions=browser", "src/index.ts"]
    )
    with log.open("w") as output, subprocess.Popen(
        command + ["serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs"],
        cwd=directory if source.is_file() else source / "packages/opencode",
        stdout=output,
        stderr=subprocess.STDOUT,
        env=env,
    ) as proc:
        try:
            for _ in range(200):
                match = re.search(r"listening on http://127\.0\.0\.1:(\d+)", log.read_text())
                if match:
                    yield "http://127.0.0.1:" + match[1]
                    return
                if proc.poll() is not None:
                    break
                time.sleep(0.1)
            raise RuntimeError("The development backend did not start")
        except Exception:
            print(log.read_text()[-14000:])
            raise
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


def exercise(
    source,
    bun,
    directory,
    tags,
    enabled,
    parallel=0,
    early=False,
    overflow=False,
    isolated=0,
    fallback=False,
    no_edit=False,
    focused=False,
    invalid_mode=None,
    invalid_calls=(),
    agent_options=None,
    model_reasoning=True,
    think_mode=True,
    thinking_control=False,
    routing_profile=None,
):
    directory.mkdir()
    workspace = directory / "workspace"
    workspace.mkdir()
    (workspace / "result.txt").write_text("starter")
    (workspace / "user-notes.txt").write_text("committed")
    (workspace / "verify.cjs").write_text(
        'if (require("node:fs").readFileSync("result.txt", "utf8") !== "pass") {'
        'console.error("result must equal pass"); process.exit(1)}'
    )
    wire_control = not thinking_control and tags == TIERS and enabled and not any((parallel, early, overflow is True, isolated, fallback, no_edit, focused))
    if wire_control:
        (workspace / "verify.cjs").write_text(
            'const value=require("node:fs").readFileSync("result.txt","utf8"); console.log("ok 1 - parser");'
            'if (value!=="pass") { console.error("not ok 2 - concurrent updates: "+value+"\\nexpected: 200\\nactual: 404\\n  at worker-check.cjs:37"); process.exit(1) }')
    verify = "node verify.cjs"
    manifest = {"success": {"test": verify}, "verifyUnchanged": bool(no_edit or focused)}
    expected_paths = [key + ".txt" for key in "ABC"[:isolated]]
    if isolated:
        for path in expected_paths:
            (workspace / path).write_text("starter")
        (workspace / "verify.cjs").write_text(
            "const fs = require('node:fs');\n"
            + "for (const path of process.argv.length > 2 ? process.argv.slice(2) : "
            + json.dumps(expected_paths)
            + ") {\n"
            + "  if (fs.readFileSync(path, 'utf8') !== 'pass') {\n"
            + "    console.error(path + ' must equal pass'); process.exit(1);\n  }\n}\n"
        )
        manifest["parallel"] = {
            "branches": [
                {
                    "name": path[0],
                    "files": [path],
                    "context": [],
                    "request": "Set " + path + " to pass.",
                }
                for path in expected_paths
            ],
            "plans": {path[0]: ["node", "verify.cjs", path] for path in expected_paths},
            "checks": {"gate": ["node", "--check", "verify.cjs"], "behavior": verify.split()},
        }
    (workspace / "sovereign.verify.json").write_text(json.dumps(manifest))
    subprocess.run(["git", "init", "-q"], cwd=workspace, check=True)
    subprocess.run(["git", "add", "."], cwd=workspace, check=True)
    subprocess.run(
        [
            "git",
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-qm",
            "Starter",
        ],
        cwd=workspace,
        check=True,
    )
    (workspace / "user-notes.txt").write_text("keep this local edit")
    if invalid_mode and not invalid_calls:
        invalid_calls = ([{"offset": 1}] if invalid_mode == "read" else
                         [{"prompt": "Check the project", "subagent_type": "general"}])
    trace = []
    with provider(
        workspace, tags, trace, parallel, early, overflow, isolated, fallback, no_edit, focused, invalid_mode, invalid_calls
    ) as ollama:
        thread = threading.Thread(target=ollama.serve_forever, daemon=True)
        thread.start()
        try:
            config = {
                "model": "ollama/" + tags[0],
                "small_model": "ollama/" + tags[0],
                "agent": {name: {"options": {"adaptiveThinking": True, **(agent_options or {})}} for name in ("code", "general")},
                "disabled_providers": ["kilo", "apertis"],
                "provider": {
                    "ollama": {
                        "npm": "@ai-sdk/openai-compatible",
                        "options": {"baseURL": f"http://127.0.0.1:{ollama.server_port}/v1"},
                        "models": {
                            tag: {
                                "name": tag,
                                "reasoning": model_reasoning,
                                "tool_call": True,
                                "limit": {"context": 32768, "output": 2048},
                            }
                            for tag in tags
                        },
                    }
                },
                "permission": {
                    "*": "deny",
                    "read": "allow",
                    "edit": "allow",
                    "task": "allow",
                    "background_process": "allow",
                    "bash": {
                        verify: "allow",
                        **(
                            {
                                "node --check verify.cjs": "allow",
                                **{verify + " " + path: "allow" for path in expected_paths},
                            }
                            if isolated
                            else {}
                        ),
                    },
                },
                "snapshot": True,
            }
            if invalid_mode == "deny":
                config["permission"]["edit"] = {"*": "allow", "*private.txt": "deny"}
            routing = directory / "routing.json"
            routing.write_text(json.dumps({"suite": "gemma", "autoEscalation": enabled,
                                           **({} if think_mode is None else {"thinkMode": think_mode})}))
            if routing_profile:
                routing.write_bytes(Path(routing_profile).read_bytes())
            secret = secrets.token_hex(16)
            auth = base64.b64encode(("kilo:" + secret).encode()).decode()
            env = {
                key: value
                for key, value in os.environ.items()
                if not re.match(
                    r"^GIT_CONFIG_(COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$",
                    key,
                    re.IGNORECASE,
                )
            }
            env.update(
                KILO_SERVER_PASSWORD=secret,
                KILO_CONFIG_CONTENT=json.dumps(config),
                KILO_DISABLE_MODELS_FETCH="1",
                KILO_DISABLE_AUTOUPDATE="1",
                KILO_DISABLE_EXTERNAL_SKILLS="1",
                KILO_EXPERIMENTAL_BACKGROUND_SUBAGENTS="true",
                SOVEREIGN_AUTO_SWITCH_FILE=str(routing),
                XDG_CONFIG_HOME=str(directory / "config"),
                XDG_DATA_HOME=str(directory / "data"),
                XDG_STATE_HOME=str(directory / "state"),
            )
            if focused:
                env["SOVEREIGN_REPAIR_EXPERIMENT"] = "focused"
                env["SOVEREIGN_REPAIR_SCOPE"] = json.dumps(
                    {"directory": str(workspace), "file": "result.txt", "context": ["verify.cjs"]}
                )
            if isolated:
                env["SOVEREIGN_PARALLEL_MODULE"] = str(
                    Path(__file__).resolve().parents[2] / "src/plugins/parallel.mjs"
                )
            with backend(source, bun, directory, env) as endpoint:

                def request(path, body=None):
                    headers = {
                        "Authorization": "Basic " + auth,
                        "x-kilo-directory": str(workspace),
                        "Content-Type": "application/json",
                    }
                    data = None if body is None else json.dumps(body).encode()
                    try:
                        with urlopen(
                            Request(endpoint + path, data=data, headers=headers), timeout=100
                        ) as response:
                            return json.load(response)
                    except HTTPError as error:
                        raise RuntimeError(error.read().decode()) from error

                session = request("/session", {})["id"]
                request(
                    "/session/" + session + "/message",
                    {
                        "agent": "code",
                        "model": {"providerID": "ollama", "modelID": tags[0]},
                        "parts": [
                            {
                                "type": "text",
                                "text": (
                                    "Run the configured isolated worker plan and verify the change."
                                    if isolated
                                    else "Set result.txt to pass and verify the change."
                                ),
                            }
                        ],
                    },
                )

                def verification():
                    messages = request("/session/" + session + "/message")
                    return [
                        part["state"].get("title")
                        for message in messages
                        for part in message["parts"]
                        if part.get("tool") == "background_process"
                        and part["state"].get("input", {}).get("automatic") is True
                    ]

                if invalid_mode:
                    stored = request("/session/" + session + "/message")
                    (directory / "messages.json").write_text(json.dumps(stored))
                    parts = [p for msg in stored for p in msg["parts"]]
                    invalid = [p["state"] for p in parts if p.get("tool") == ("read" if invalid_mode == "read" else "task")]
                    assert invalid and all(item["status"] == "error" for item in invalid), invalid
                    assert all(item["input"] == invalid_calls[i % len(invalid_calls)] for i, item in enumerate(invalid))
                    recorded = [json.loads(line) for line in (directory / "retry-requests.jsonl").read_text().splitlines()]
                    assert all(row["endpoint"] == "/api/chat" and "task" in row["tools"] and not row["format"] for row in recorded)
                    assert all(any(f["error"] == invalid[0]["error"] for f in r["evidence"]["invalidToolAttempts"]) for r in recorded)
                    assert "different permitted action" in recorded[0]["evidence"]["nextAction"]
                    models = {row["model"] for row in recorded}
                    assert models == (set(tags) if invalid_mode in ("handoff","deny","report") else {tags[0]}), models
                    if invalid_mode in ("correct", "handoff", "off", "read"):
                        assert (workspace / "result.txt").read_text() == "pass" and verification()[-1] == "Project verification passed"
                    else:
                        assert (workspace / "result.txt").read_text() == "starter" and not (workspace / "private.txt").exists()
                    if invalid_mode == "stuck":
                        assert len(invalid) == 6 and not stored[-1]["info"].get("error"), stored[-1]
                        assert any("Repeated invalid tool attempt" in r["evidence"]["nextAction"] for r in recorded)
                        assert any((r.get("notice") or "").startswith("Repeated attempt detected\n") for r in recorded)
                        assert "reason=repeated-failure" in (directory/"backend.log").read_text()
                    if invalid_mode == "report":
                        assert any("Repeated attempt at the same checkpoint" in r["evidence"]["nextAction"] for r in recorded)
                        assert any((r.get("notice") or "").startswith("Repeated attempt detected\n") for r in recorded)
                        assert "reason=repeated-failure" in (directory/"backend.log").read_text()
                    if invalid_mode == "deny":
                        assert any(p.get("tool") == "write" and p["state"]["status"] == "error" for p in parts)
                    print("Malformed call recovery", invalid_mode, len(invalid), sorted(models), flush=True)
                    return
                wire = [json.loads(line) for line in (directory / "thinking-wire.jsonl").read_text().splitlines()]
                if agent_options is not None or not model_reasoning:
                    expected = (agent_options or {}).get("think")
                    if "reasoningEffort" in (agent_options or {}):
                        expected = False if agent_options["reasoningEffort"] == "none" else agent_options["reasoningEffort"]
                    states = [row["think"] for row in wire if row["tools"]]
                    if expected is True and think_mode:
                        assert states[0] is False and True in states, states
                    else:
                        assert all(value == expected for value in states), (expected, states)
                if not think_mode:
                    states = [row["think"] for row in wire if row["tools"] or row["branch"]]
                    assert len(states) > 1 and all(value is False for value in states), states
                if directory.name in ("all-tiers", "fixed", "isolated-two", "isolated-fixed"):
                    for tag in (tags if enabled else tags[:1]):
                        values = [row["think"] for row in wire if row["model"] == tag and
                                  (row["branch"] == "B.txt" if isolated else row["tools"])]
                        assert values and values[0] is False, (tag, values)
                        if not enabled or tag != tags[-1]:
                            assert True in values and all(values[values.index(True):]), (tag, values)
                if focused:
                    assert [row for row in trace if isinstance(row, tuple)] == [
                        ("focused", tags[0])
                    ] * 2, trace
                    assert (workspace / "result.txt").read_text() == "pass"
                    assert verification()[-1] == "Focused repair verified", verification()
                    print(
                        "Normal Code turn rejected a malformed edit and verified the next strategy at the original tier."
                    )
                elif isolated:
                    if fallback:
                        hints = [event[1:] for event in trace if isinstance(event, tuple) and event[0] == "parallel-hint"]
                        # An explicitly requested plan can start before the first model call.
                        # Offer it once if still pending and suppress the hint after dispatch.
                        if hints[:1] == [(False, True)]:
                            hints = hints[1:]
                        assert hints and all(hint == (True, False) for hint in hints), hints
                    ordered = [
                        item
                        for item in trace
                        if isinstance(item, tuple) and item[0] == "isolated-attempt"
                    ]
                    assert (
                        sorted(path for _, path, tag in ordered[:isolated] if tag == tags[0])
                        == expected_paths
                    ), ordered
                    expected_tiers = list(tags) if enabled else [tags[0]]
                    assert (
                        list(dict.fromkeys(tag for _, path, tag in ordered if path == "B.txt"))
                        == expected_tiers
                    ), ordered
                    parts = [
                        part["state"]
                        for message in request("/session/" + session + "/message")
                        for part in message["parts"]
                        if part.get("tool") == "background_process"
                        and part["state"].get("input", {}).get("action") == "verify_parallel"
                    ]
                    assert len(parts) == 1, parts
                    receipt = parts[0].get("metadata", {}).get("parallel", {})
                    assert receipt.get("status") == (
                        "passed" if enabled and not fallback else "branch-failed"
                    ), parts
                    assert [(workspace / path).read_text() for path in expected_paths] == (
                        ["pass"] * isolated if enabled else ["starter"] * isolated
                    )
                    if enabled:
                        assert "Project verification passed" in verification()
                    if fallback:
                        assert ("parent-fallback", "main", tags[0]) in trace, trace
                        checks = [
                            part["state"].get("metadata", {}).get("parallel", {})
                            for message in request("/session/" + session + "/message")
                            for part in message["parts"]
                            if part.get("tool") == "background_process"
                            and part["state"].get("input", {}).get("action") == "verify_project"
                        ]
                        assert any(
                            check.get("status") == "passed"
                            and any(
                                event.get("phase") == "reused" and event.get("branch") == "A"
                                for event in check.get("events", [])
                            )
                            for check in checks
                        ), checks
                        print(
                            "Parent repaired the failed branch and reused the verified worker changes."
                        )
                    else:
                        print(
                            f"{isolated} isolated workers, {'escalation on' if enabled else 'escalation off'}: {receipt['status']}, {expected_tiers}"
                        )
                elif parallel:
                    deadline = time.monotonic() + 60
                    while (
                        "Project verification passed" not in verification()
                        and time.monotonic() < deadline
                    ):
                        time.sleep(0.2)
                    events = [entry for entry in trace if isinstance(entry, tuple)]
                    assert [event[0] for event in events] == ["started"] * parallel + [
                        "finished"
                    ] * parallel, events
                    assert len({(event[1], event[2]) for event in events}) == parallel, events
                    assert all(event[2] == tags[0] for event in events), events
                    assert "Project verification passed" in verification()
                    assert (workspace / "result.txt").read_text() == "pass"
                    print(
                        f"{parallel} overlapping same-tier workers returned to the parent. Combined result passed verification."
                    )
                else:
                    checks = verification()
                    if not enabled and not no_edit and not early and not overflow:
                        records=[json.loads(line) for line in (directory/"retry-requests.jsonl").read_text().splitlines()]
                        assert any((r.get("notice") or "").startswith('Repeated attempt detected\nInspect the first failing check "test"')
                                   and r["evidence"]["currentCandidate"] in r["notice"] for r in records)
                    ordered = list(
                        dict.fromkeys(entry for entry in trace if isinstance(entry, str))
                    )
                    assert ordered == (list(tags) if enabled else [tags[0]]), (ordered, checks)
                    wanted = (
                        "Project verification passed"
                        if enabled
                        else "Project verification incomplete"
                    )
                    assert checks and checks[-1] == wanted, checks
                    expected_content = (
                        "pass" if enabled else "starter" if no_edit == "repeat" else tags[0]
                    )
                    assert (workspace / "result.txt").read_text() == expected_content
                    if early:
                        assert ("early-feedback", tags[0]) in trace, trace
                    if early == "read":
                        assert ("early-pass-after-reads", tags[-1]) in trace, trace
                    log = (directory / "backend.log").read_text()
                    if no_edit is True:
                        assert ("completed-without-edit", tags[0]) in trace, trace
                        retries = (directory / "retry-requests.jsonl").read_text().splitlines()
                        assert any(
                            row["model"] == tags[0] and any(
                                not attempt["passed"] and "result must equal pass" in attempt["details"]
                                for attempt in row["evidence"]["attempts"]
                            ) for row in map(json.loads, retries)
                        )
                    if overflow:
                        assert "sovereign context recovery" in log
                    if no_edit == "repeat":
                        assert "reason=repeated-failure" in log
                        retries = (directory / "retry-requests.jsonl").read_text().splitlines()
                        assert any((row.get("notice") or "").startswith("Repeated attempt detected\n") for row in map(json.loads, retries))
                    elif not enabled:
                        assert "sovereign recovery stalled" in log
                    print(
                        f"{'Escalation on' if enabled else 'Escalation off'}: {ordered}, {checks}"
                    )
                if wire_control or (isolated and enabled and not fallback):
                    records = [json.loads(line) for line in (directory / "retry-requests.jsonl").read_text().splitlines()]
                    kind = "parent" if wire_control else "worker"
                    relevant = [r for r in records if r["kind"] == kind]
                    assert {tags[0], tags[1]} <= {r["model"] for r in relevant}, relevant
                    assert len({r["evidence"]["planRevision"] for r in relevant}) == 1, relevant
                    for row in relevant:
                        evidence = row["evidence"]
                        assert evidence["originalCheckpoint"] and evidence["currentCandidate"] and evidence["attempts"], row
                        if wire_control:
                            assert "write" in row["tools"] and not row["format"], row
                            assert "result.txt" in evidence["workingTreeChanges"], row
                            text = json.dumps(evidence["attempts"])
                            assert all(item in text for item in ("ok 1 - parser", "actual: 404", "worker-check.cjs:37")), row
                    if wire_control:
                        assert any(any(a["stale"] for a in row["evidence"]["attempts"]) for row in relevant), relevant
                assert (workspace / "user-notes.txt").read_text() == "keep this local edit"
        finally:
            ollama.shutdown()
            thread.join()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Kilo checkout or compiled CLI executable")
    parser.add_argument("--bun", default="bun")
    parser.add_argument("--isolated-only", action="store_true")
    parser.add_argument("--thinking-only", action="store_true", help="Exercise native thinking defaults, recovery, overrides and workers")
    parser.add_argument("--focused-only", action="store_true")
    parser.add_argument("--group", choices=("integration", "recovery"), help="Run one release control group")
    parser.add_argument("--output", type=Path, help="Retain controlled workspaces and outcomes in a new directory")
    args = parser.parse_args()
    if args.output:
        args.output = args.output.resolve()
        args.output.mkdir(parents=True, exist_ok=False)
    failed = []
    def run_control(source, bun, case, tags, enabled, **options):
        group = "integration" if options.get("isolated") or options.get("parallel") else "recovery"
        if args.group and args.group != group:
            return
        if not args.output:
            return exercise(source, bun, case, tags, enabled, **options)
        result = {"kind": "scripted", "group": group, "case": case.name}
        start = time.monotonic()
        try:
            exercise(source, bun, case, tags, enabled, **options)
            result["passed"] = True
        except Exception as error:
            result.update(passed=False, error=repr(error))
            failed.append(case.name)
        result["wallSeconds"] = round(time.monotonic() - start, 2)
        with (args.output / "results.jsonl").open("a") as file:
            file.write(json.dumps(result) + "\n")
        print(json.dumps(result), flush=True)

    with (nullcontext(args.output) if args.output else tempfile.TemporaryDirectory(prefix="sovereign-live-recovery-")) as tmp:
        directory = Path(tmp)
        source = args.source.resolve()
        if args.thinking_only:
            for name, enabled, options in (
                ("all-tiers", True, {}), ("fixed", False, {}), ("isolated-two", True, {"isolated": 2}),
                ("isolated-fixed", False, {"isolated": 2}), ("explicit-off", False, {"agent_options": {"reasoningEffort": "none"}}),
                ("default-off", False, {"think_mode": None}), ("disabled-workers", False, {"think_mode": False, "isolated": 2}),
                ("explicit-on", False, {"agent_options": {"think": True}}), ("unsupported", False, {"model_reasoning": False}),
            ):
                run_control(source, args.bun, directory / name, TIERS, enabled, thinking_control=True, **options)
            if failed:
                raise SystemExit("Failed controls: " + ", ".join(failed))
            return
        if not args.isolated_only and not args.focused_only:
            for mode in ("correct", "handoff", "off", "deny", "report", "stuck", "read"):
                run_control(source, args.bun, directory / ("invalid-" + mode), TIERS[:2], mode not in ("off", "stuck"), invalid_mode=mode)
        if not args.isolated_only:
            run_control(source, args.bun, directory / "focused", TIERS, True, focused=True)
        if args.focused_only:
            if failed:
                raise SystemExit("Failed controls: " + ", ".join(failed))
            return
        if not args.isolated_only:
            run_control(source, args.bun, directory / "overflow-after-check", TIERS, True, overflow="after-check")
        run_control(source, args.bun, directory / "isolated-two", TIERS, True, isolated=2)
        run_control(source, args.bun, directory / "isolated-three", TIERS, True, isolated=3)
        run_control(source, args.bun, directory / "isolated-fixed", TIERS, False, isolated=2)
        run_control(
            source,
            args.bun,
            directory / "isolated-fallback",
            TIERS,
            True,
            isolated=2,
            fallback=True,
        )
        if not args.isolated_only:
            run_control(source, args.bun, directory / "all-tiers", TIERS, True)
            run_control(source, args.bun, directory / "missing-middle", (TIERS[0], TIERS[-1]), True)
            run_control(source, args.bun, directory / "fixed", TIERS, False)
            run_control(source, args.bun, directory / "two-workers", (TIERS[0],), True, parallel=2)
            run_control(source, args.bun, directory / "three-workers", (TIERS[0],), True, parallel=3)
            run_control(
                source, args.bun, directory / "inline", (TIERS[0], TIERS[-1]), True, early=True
            )
            run_control(
                source,
                args.bun,
                directory / "read-stall",
                (TIERS[0], TIERS[-1]),
                True,
                early="read",
            )
            run_control(
                source, args.bun, directory / "unchanged", (TIERS[0], TIERS[-1]), True, no_edit=True
            )
            run_control(
                source,
                args.bun,
                directory / "repeat-inspection",
                (TIERS[0],),
                False,
                no_edit="repeat",
            )
            run_control(
                source, args.bun, directory / "overflow", (TIERS[0], TIERS[-1]), True, overflow=True
            )
    if failed:
        raise SystemExit("Failed controls: " + ", ".join(failed))


if __name__ == "__main__":
    main()
