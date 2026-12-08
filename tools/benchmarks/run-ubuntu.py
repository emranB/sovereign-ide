"""Run the Gemma coding fixtures on Ubuntu and retain the full evidence."""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor, wait
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import shutil
import subprocess
import tempfile
import time
from urllib.request import ProxyHandler, Request, build_opener

TOOLS = Path(__file__).resolve().parent
ROOT = TOOLS.parents[1]
TESTS = ROOT / "tests"
HARNESS = runpy.run_path(str(TOOLS / "live-recovery.py"))
TIERS = HARNESS["TIERS"]
PRODUCTION_TIERS = TIERS
NANO_ROUTE = (PRODUCTION_TIERS[0], "nemotron-nano:9b-v2-q4_K_M")
CAPPED_TIERS = {"e4b": PRODUCTION_TIERS[:1], "26b": PRODUCTION_TIERS[:2], "nano": NANO_ROUTE}
EMBEDDING = "embeddinggemma-2:270m"
CASES = {
    "test1": {"server.mjs", "public/app.js", "public/index.html", "public/style.css"},
    "test2": {"monitor.c"},
    "test3": {"migrate.py"},
    "test5": {"exchange.cpp"},
}


CXX_FIXTURE_TREE = "1ef9d269899bdf22c540d0e3213eda6bf67f5c70"
HISTORICAL_CASES = ("test1", "test2", "test3")


def git(workspace, *args):
    return subprocess.check_output(["git", "-C", str(workspace), *args], text=True).rstrip("\n")


def wait_for_terminal_log(path, session, timeout=5.0):
    """Read the exact session marker while the process can still flush its log."""
    deadline = time.monotonic() + timeout
    markers = [f'message="sovereign {event}" session.id={session} ' for event in ("verified", "terminal")]
    while True:
        text = path.read_text(errors="replace")
        if any(marker in text for marker in markers) or time.monotonic() >= deadline:
            return text
        time.sleep(0.1)


def fixture_path(case):
    if case not in CASES:
        raise ValueError(f"Unknown pinned fixture {case}")
    return TESTS / ("test_" + case[4:])


def verify_fixture(case):
    relative = fixture_path(case).relative_to(ROOT).as_posix()
    original = CXX_FIXTURE_TREE if case == "test5" else git(ROOT, "rev-parse", f"6a74bb0:tests/{case}")
    current = git(ROOT, "rev-parse", f"HEAD:{relative}")
    if current != original or git(ROOT, "status", "--porcelain", "--untracked-files=all", "--", relative):
        raise RuntimeError(f"Fixture or grader differs from the pinned tree for {case}")
    return original


def measurements(messages, start_ms):
    tiers = {}
    first_build = None
    first_verified = None
    first_edited_build = None
    edits = False
    strategies = []
    for message in messages:
        info = message["info"]
        if info["role"] != "assistant":
            continue
        model = info["modelID"]
        counts = tiers.setdefault(
            model,
            {
                "input": 0,
                "cachedInput": 0,
                "output": 0,
                "reasoning": 0,
                "summarySeconds": 0,
                "summaries": 0,
            },
        )
        tokens = info.get("tokens", {})
        counts["input"] += tokens.get("input", 0)
        counts["cachedInput"] += tokens.get("cache", {}).get("read", 0)
        counts["output"] += tokens.get("output", 0)
        counts["reasoning"] += tokens.get("reasoning", 0)
        if info.get("summary"):
            counts["summaries"] += 1
            clock = info["time"]
            counts["summarySeconds"] += (
                clock.get("completed", clock["created"]) - clock["created"]
            ) / 1000
        for part in message["parts"]:
            state = part.get("state", {})
            if (
                part.get("tool") in ("edit", "write", "apply_patch", "multiedit")
                and state.get("status") == "completed"
                and not str(state.get("output", "")).startswith(
                    ("No change.", "Repeated write skipped.")
                )
            ):
                edits = True
            if part.get("tool") != "background_process" or state.get("status") != "completed":
                continue
            end = state.get("time", {}).get("end")
            if end is None:
                continue
            elapsed = round((end - start_ms) / 1000, 3)
            if state.get("input", {}).get("strategy"):
                strategies.append(
                    {
                        "model": model,
                        "strategy": state["input"]["strategy"],
                        "time": elapsed,
                        "candidate": state["input"].get("candidate"),
                        "result": state.get("title"),
                    }
                )
            checks = state.get("metadata", {}).get("checks") or []
            if state.get("title") in ("Focused repair verified", "Focused repair progress"):
                edits = True
            buildable = any(
                c.get("evidence", {}).get("buildable")
                or c["passed"]
                and c["name"] in ("test", "build")
                or "Check failed at " in c["output"]
                for c in checks
            )
            if buildable and first_build is None:
                first_build = elapsed
            if buildable and edits and first_edited_build is None:
                first_edited_build = elapsed
            if first_verified is None and state.get("title") in (
                "Project verification passed",
                "Focused repair verified",
            ):
                first_verified = elapsed
    return {
        "codingAndSummaryByTier": tiers,
        "firstObservedBuildableSeconds": first_build,
        "firstObservedEditedBuildableSeconds": first_edited_build,
        "firstVerifiedSeconds": first_verified,
        "strategies": strategies,
    }


def production_config(ollama):
    config = json.loads(subprocess.check_output(["node", str(ROOT / "src/local-config.mjs"), "gemma"], text=True))
    indexing = config.get("indexing", {})
    if (config.get("model") != "ollama/" + PRODUCTION_TIERS[0]
            or config.get("memory_model") != config["model"] or config.get("small_model") != config["model"]
            or indexing.get("enabled") is not True or indexing.get("model") != EMBEDDING
            or indexing.get("provider") != "ollama" or indexing.get("vectorStore") != "lancedb"
            or indexing.get("dimension") != 512):
        raise ValueError("Production Gemma profile or EmbeddingGemma/LanceDB configuration differs from the qualified profile")
    models = config["provider"]["ollama"]["models"]
    if not set(PRODUCTION_TIERS) <= models.keys():
        raise ValueError("Configured Ollama catalog is missing a production Gemma tier")
    config["provider"]["ollama"]["options"]["baseURL"] = ollama + "/v1"
    indexing["ollama"]["baseUrl"] = ollama
    return config


def finish_index(request, directory, receipt_name="indexing-end.json", idle_seconds=90):
    last_status = None
    while True:
        status = request("/indexing/status")
        if status["state"] in ("Complete", "Disabled", "Error"):
            break
        now = time.monotonic()
        if status != last_status:
            last_status = status
            deadline = now + idle_seconds
        if now >= deadline:
            break
        time.sleep(.5)
    # The backend namespaces its store for named model suites. Custom or
    # unconfigured routing uses the original, unqualified LanceDB directory.
    routing = directory / "routing.json"
    policy = json.loads(routing.read_text()) if routing.is_file() else None
    family = policy.get("suite") if isinstance(policy, dict) else None
    relative = Path("state/kilo/indexing") / (family if family in ("gemma", "qwen") else "") / "lancedb"
    store = directory / relative
    files = sum(p.is_file() for p in store.rglob("*.lance"))
    vectors = sum(p.is_file() and not p.is_symlink() and p.stat().st_size > 0
                  for p in store.glob("workspace-*/vector.lance/data/*.lance"))
    receipt = {"status": status, "store": str(relative), "lanceFiles": files, "vectorFiles": vectors,
               "passed": status["state"] == "Complete" and vectors > 0}
    if not receipt["passed"]:
        receipt["reason"] = ("no-vector-data" if status["state"] == "Complete" else
                             status["state"].lower() if status["state"] in ("Disabled", "Error") else "idle-timeout")
    (directory / receipt_name).write_text(json.dumps(receipt, indent=2))
    return receipt


def start_session(request, directory, production):
    if production:
        request("/indexing/consent", {"enabled": True}, method="PUT")
        # Let the indexer's 120-second validation run without competing generation requests.
        receipt = finish_index(request, directory, "indexing-start.json", idle_seconds=180)
        if not receipt["passed"]:
            raise RuntimeError("Initial index unavailable: " + json.dumps(receipt))
    return request("/session", {})["id"]


def check_workspace_runtime(source, env):
    if source.is_file() and (env.get("SOVEREIGN_AGENT_MODE") or env.get("SOVEREIGN_BACKEND_ENDPOINT_FILE")):
        helper = source.resolve().with_name("workspace.py")
        if not helper.is_file():
            raise RuntimeError(f"Packaged backend is missing {helper}. Use the CLI in its complete release directory.")


def fixture_decision(pending, kind, messages, workspace, editable, checks):
    link = pending.get("tool") or {}
    if not link.get("messageID") or not link.get("callID"):
        return False
    part = next((p for m in messages if m["info"]["role"] == "assistant" and m["info"]["id"] == link["messageID"]
                 for p in m["parts"] if p.get("type") == "tool" and p.get("callID") == link["callID"]
                 and p["state"]["status"] == "running"), None)
    if part is None:
        return False
    data = part["state"]["input"]
    if kind == "permission" and part["tool"] == "bash":
        meta = pending.get("metadata") or {}
        command = data.get("command")
        confinement = meta.get("confinement")
        if "candidateCheck" in data:
            info = meta.get("alternatives")
            token = data.get("candidateCheck")
            if not (isinstance(token, str) and re.fullmatch(r"[a-fA-F0-9-]{36}", token) and meta.get("candidateCheck") == token
                    and confinement == "private source copies and registered public checks" and isinstance(info, dict)
                    and set(info) == {"file", "baseHash", "count"} and info["file"] in editable and type(info["count"]) is int
                    and 1 <= info["count"] <= 3 and meta.get("disableAlways") is True):
                return False
            target = workspace / info["file"]
            if target.is_symlink() or not target.is_file() or hashlib.sha256(target.read_bytes()).hexdigest() != info["baseHash"]:
                return False
            previous = [p["state"] for m in messages if m["info"]["role"] == "assistant" for p in m["parts"]
                        if p.get("type") == "tool" and p.get("tool") == "bash" and p["state"]["status"] == "completed"]
            if "traceMissingException" in meta:
                original = [st for st in previous if st["input"].get("command") == command
                            and not st["input"].get("candidateCheck") and not st["input"].get("sqliteSchema")]
                if not (meta["traceMissingException"] is True and meta.get("originalOnly") is True and original
                        and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,63}\.py", info["file"])
                        and re.search(r"^AssertionError: [^\n]+ not raised(?:$| )", original[-1].get("output", ""), re.M)):
                    return False
            if not any(st["input"].get("command") == command and
                       ((meta.get("originalOnly") is True and not meta.get("sqliteSchema") and not meta.get("instrumentation")
                         and not st["input"].get("candidateCheck") and not st["input"].get("sqliteSchema")
                         and (re.fullmatch(r"python3? -m unittest [A-Za-z_][A-Za-z0-9_.]*", command or "") or
                              (Path(info["file"]).suffix in {".cc", ".cpp", ".cxx", ".mm"} and
                               re.fullmatch(r"node [A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*\.[cm]?js", command or "") and
                               st.get("metadata", {}).get("exit") not in (None, 0) and not st["input"].get("instrumentation")))) or
                        (meta.get("sqliteSchema") and st["input"].get("sqliteSchema") == meta["sqliteSchema"]) or
                        (meta.get("instrumentation") == "undefined-behavior" and st["input"].get("instrumentation") == "undefined-behavior"))
                       for st in previous):
                return False
        elif "sqliteSchema" in data:
            plan = data["sqliteSchema"]
            if not (confinement == "read-only source and disposable SQLite snapshots" and meta.get("sqliteSchema") == plan
                    and re.fullmatch(r"python3? -m unittest [A-Za-z_][A-Za-z0-9_.]*", command or "")
                    and isinstance(plan, dict) and set(plan) in ({"version", "constraints"}, {"version", "constraints", "unsupportedCli"})
                    and type(plan["version"]) is int and 0 <= plan["version"] <= 2147483647
                    and isinstance(plan["constraints"], list) and 1 <= len(plan["constraints"]) <= 32):
                return False
            if "unsupportedCli" in plan:
                cli = plan["unsupportedCli"]
                if not (isinstance(cli, dict) and set(cli) in ({"file", "version"}, {"file", "version", "repeatNoop"})
                        and ("repeatNoop" not in cli or cli["repeatNoop"] is True) and isinstance(cli["file"], str)
                        and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,63}\.py", cli["file"]) and cli["file"] in editable
                        and type(cli["version"]) is int and cli["version"] == plan["version"] + 1 and cli["version"] <= 2147483647):
                    return False
            for rule in plan["constraints"]:
                keys = {"table", "column", "kind"}
                if not isinstance(rule, dict) or rule.get("kind") not in {"not_null", "unique", "nonnegative", "foreign_key"}:
                    return False
                if rule["kind"] == "foreign_key":
                    keys.update(("refTable", "refColumn"))
                if set(rule) != keys or any(not isinstance(rule[k], str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,63}", rule[k]) for k in keys - {"kind"}):
                    return False
        elif confinement not in {"read-only workspace", "private loopback and disposable verification workspace"}:
            return False
        return (pending.get("permission") == "bash" and command in checks
                and pending.get("patterns") == [command] and meta.get("command") == command
                and meta.get("workdir") == str(workspace))
    operation = part["tool"]
    if operation not in {"write", "edit"} or not isinstance(data.get("filePath"), str):
        return False
    target = workspace / data["filePath"]
    if target not in {workspace / name for name in editable}:
        return False
    try:
        if target.resolve(strict=True) != target or not target.is_file():
            return False
    except (OSError, RuntimeError):
        return False
    if kind == "permission":
        meta = pending.get("metadata") or {}
        return (pending.get("permission") == "edit" and meta.get("filepath") == str(target)
                and meta.get("operation") == operation and pending.get("patterns") == [str(target.relative_to(workspace))])
    questions = pending.get("questions", [])
    if len(questions) != 1:
        return False
    q = questions[0]
    return (pending.get("blocking") is True and q.get("header") == "Filesystem target" and q.get("custom") is False
            and q.get("question") == f"Authorize {operation} on {target} for this call?"
            and [option.get("label") for option in q.get("options", [])] == ["Authorize this target", "Deny"])


def submit_fixture(request, session, body, directory, editable, checks):
    route = f"/session/{session}/message"
    workspace = directory / "workspace"
    with ThreadPoolExecutor(1) as pool:
        turn = pool.submit(request, route, body, timeout=3600)
        try:
            while not wait([turn], timeout=.25).done:
                for kind in ("question", "permission"):
                    for pending in request("/" + kind):
                        if pending["sessionID"] != session:
                            continue
                        allow = fixture_decision(pending, kind, request(route), workspace, editable, checks)
                        path = f"/{kind}/{pending['id']}"
                        if kind == "permission":
                            request(path + "/reply", {"reply": "once" if allow else "reject"})
                        elif allow:
                            request(path + "/reply", {"answers": [["Authorize this target"]]})
                        else:
                            request(path + "/reject", {})
                        receipt = {"id": pending["id"], "session": session, "kind": kind, "allowed": allow}
                        with (directory / "decisions.jsonl").open("a") as stream:
                            stream.write(json.dumps(receipt) + "\n")
            return turn.result()
        except BaseException:
            request(f"/session/{session}/abort", {})
            raise


def run_case(source, bun, ollama, run, case, arm=None, production=False, single_model=None, embedding_origin=None, think_mode=False, nano_handoff=False):
    check_workspace_runtime(source, os.environ)
    beginning = time.monotonic()
    if nano_handoff and (not production or single_model):
        raise ValueError("Nano handoff requires the production E4B primary")
    tiers = (single_model,) if single_model else NANO_ROUTE if nano_handoff else PRODUCTION_TIERS if production else TIERS
    directory = run / ("test_" + case[4:] if production else case)
    workspace = directory / "workspace"
    react = case == "test4"
    if react:
        (workspace / "tests/test_3/e4b").mkdir(parents=True)
        (workspace / "sovereign.verify.json").write_text(json.dumps({"success": {"build": "npm --prefix tests/test_3/e4b run build"}}))
    else:
        shutil.copytree(fixture_path(case) / "starter", workspace)
    git(workspace, "init", "-q")
    git(workspace, "add", ".")
    git(
        workspace,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-qm",
        "Starter",
    )

    if arm or (production and not react):
        pinned_fixture = verify_fixture(case)
        original = git(ROOT, "rev-parse", f"{pinned_fixture}:starter")
        if git(workspace, "rev-parse", "HEAD^{tree}") != original:
            raise RuntimeError("Workspace differs from the pinned starter before submission")
    if case == "test5":
        cache = Path(os.environ.get("SOVEREIGN_BENCHMARK_CACHE", Path.home() / ".cache/sovereign-benchmarks/libzmq"))
        stage = runpy.run_path(str(fixture_path(case) / "prepare.py"))["prepare"](cache.resolve())
        shutil.copytree(stage, workspace / "deps")
        git(workspace, "add", "--force", "--", "deps")
        git(workspace, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
            "commit", "-qm", "Stage the dependency compiled from pinned upstream source")
        shutil.copyfile(stage / "source.json", directory / "libzmq-source.json")
        worker = Path(os.environ.get("SOVEREIGN_BENCH_WORKER", source.resolve().parent))
        if not all((worker / name).is_file() for name in ("workspace.py", "bwrap", "rg")):
            raise RuntimeError("Set SOVEREIGN_BENCH_WORKER to the complete qualified worker directory")
    if production:
        config = production_config(ollama)
    else:
        config = json.loads((ROOT / "kilo.jsonc").read_text())
        config["provider"]["ollama"]["options"]["baseURL"] = ollama + "/v1"
        models = config["provider"]["ollama"]["models"]
        config["provider"]["ollama"]["models"] = {tier: models[tier] for tier in TIERS}
        config["indexing"]["ollama"]["baseUrl"] = ollama
        config["indexing"]["enabled"] = False
        config.pop("memory_model", None)
    if single_model:
        if not production or case != "test1" or not embedding_origin:
            raise ValueError("Single-model adapter requires a production Shift Board run and embedding endpoint")
        selected = "ollama/" + single_model
        config.update(model=selected, small_model=selected, memory_model=selected)
        config["provider"]["ollama"]["models"] = {single_model: {
            "name": single_model, "tool_call": True, "limit": {"context": 12288, "output": 2048},
        }}
        for agent in config["agent"].values():
            agent["model"] = selected
        config["indexing"]["ollama"]["baseUrl"] = embedding_origin
    if nano_handoff:
        primary, nano = NANO_ROUTE
        models = config["provider"]["ollama"]["models"]
        config["provider"]["ollama"]["models"] = {primary: models[primary], nano: dict(models[primary], name=nano)}
    config["enabled_providers"] = ["ollama"]
    manifest = json.loads((workspace / "sovereign.verify.json").read_text())
    commands = {command: "allow" for command in manifest["success"].values()}
    if case == "test1":
        commands["node browser.smoke.cjs --stub"] = "allow"
    config["permission"] = {
        "*": "deny",
        "read": "allow",
        "glob": "allow",
        "grep": "allow",
        "edit": "allow",
        "task": "allow",
        "todowrite": "allow",
        "background_process": "allow",
        "sovereign_background_process": "allow",
        "bash": {"*": "deny", **commands, "git status*": "allow", "ls": "allow"},
        "external_directory": "deny",
    }

    if production and not react:
        # The published case scope already distinguishes editable sources from original inputs.
        tracked = git(workspace, "ls-files", "-z").split("\0")
        config["immutable_inputs"] = {name: hashlib.sha256((workspace / name).read_bytes()).hexdigest()
                                      for name in tracked if name and name not in CASES[case]}
    if production:
        config["permission"]["codebase_search"] = "allow"
    if react:
        config["permission"]["edit"] = {"*": "deny", "tests/test_3/e4b/*": "allow"}
        config["permission"]["bash"] = "ask"
        config["permission"]["background_process"] = "ask"
    routing = directory / "routing.json"
    policy = ({"suite": "custom", "models": ["ollama/" + single_model], "strongest": "ollama/" + single_model,
               "autoEscalation": False} if single_model else {"suite": "gemma", "autoEscalation": True})
    if nano_handoff:
        policy = {"suite": "custom", "models": ["ollama/" + tier for tier in tiers],
                  "strongest": "ollama/" + tiers[-1], "autoEscalation": True}
    policy["thinkMode"] = think_mode
    routing.write_text(json.dumps(policy))
    password = secrets.token_hex(16)
    auth = base64.b64encode(("kilo:" + password).encode()).decode()
    env = {
        key: value
        for key, value in os.environ.items()
        if not re.match(r"^GIT_CONFIG_(COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$", key, re.I)
    }
    env.update(
        KILO_SERVER_PASSWORD=password,
        KILO_CONFIG_CONTENT=json.dumps(config),
        KILO_DISABLE_MODELS_FETCH="1",
        KILO_DISABLE_AUTOUPDATE="1",
        KILO_DISABLE_EXTERNAL_SKILLS="1",
        KILO_DISABLE_CLAUDE_CODE_SKILLS="1",
        KILO_TELEMETRY_LEVEL="off",
        OTEL_EXPORTER_OTLP_ENDPOINT="",
        KILO_EXPERIMENTAL_BACKGROUND_SUBAGENTS="true",
        PYTHONDONTWRITEBYTECODE="1",
        SOVEREIGN_AUTO_SWITCH_FILE=str(routing),
        SOVEREIGN_PARALLEL_MODULE=str(ROOT / "src/plugins/parallel.mjs"),
        XDG_CONFIG_HOME=str(directory / "config"),
        XDG_DATA_HOME=str(directory / "data"),
        XDG_STATE_HOME=str(directory / "state"),
    )
    if react:
        env["npm_config_yes"] = "true"
    if production:
        env.update(KILO_PLATFORM="vscode", KILO_CLIENT="vscode", XDG_CACHE_HOME=str(directory / "cache"))
    # Both the public driver and the independent grader start with the same original toolchain.
    # The diagnostic compiler is available only to the coding session in B/C.
    grade_env = dict(env)
    if production and "browser" in manifest.get("success", {}):
        env["SOVEREIGN_BROWSER_DRIVER"] = env.get("SOVEREIGN_PLAYWRIGHT_PATH") or subprocess.check_output(
            ["node", "-p", "require.resolve('playwright')"], cwd=ROOT, text=True).strip()
        env["SOVEREIGN_PLAYWRIGHT_PATH"] = str(TOOLS / "browser-evidence.cjs")
    grade_env.pop("KILO_SERVER_PASSWORD", None)
    for key in ("SOVEREIGN_REPAIR_EXPERIMENT", "SOVEREIGN_REPAIR_SCOPE", "SOVEREIGN_STUDY_CC"):
        env.pop(key, None)
        grade_env.pop(key, None)
    if arm:
        env["SHELL"] = "/bin/sh"
        if arm != "A":
            env["SOVEREIGN_REPAIR_EXPERIMENT"] = "diagnostics" if arm == "B" else "focused"
            if case == "test2":
                env["SOVEREIGN_STUDY_CC"] = shutil.which("cc") or "/usr/bin/cc"
                env["PATH"] = str(TOOLS / "firmware-study") + os.pathsep + env["PATH"]
            if arm == "C" and case in ("test2", "test3"):
                (target,) = CASES[case]
                context = sorted(
                    p.name
                    for p in workspace.iterdir()
                    if p.is_file() and p.name not in (target, "sovereign.verify.json", ".gitignore")
                )
                env["SOVEREIGN_REPAIR_SCOPE"] = json.dumps(
                    {"directory": str(workspace), "file": target, "context": context}
                )
    control = {
        "arm": arm,
        "profile": "production" if production else "historical",
        "starterTree": git(workspace, "rev-parse", "HEAD^{tree}"),
        "appRevision": git(ROOT, "rev-parse", "HEAD"),
        "modelConfig": config,
        "routing": json.loads(routing.read_text()),
        "checks": manifest,
        "case": case,
    }
    if case == "test5":
        control.update(originalStarterTree=original, dependency=json.loads((stage / "source.json").read_text()))
    if source.is_dir():
        control["backendRevision"] = git(source, "rev-parse", "HEAD")
    else:
        with source.open("rb") as stream:
            digest = hashlib.sha256()
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
        control["binarySha256"] = digest.hexdigest()
    (directory / "controls.json").write_text(json.dumps(control, indent=2))
    started = datetime.now(timezone.utc).isoformat()
    prompt = (
        "Implement the complete task in README.md. Work only in this workspace, preserve the "
        "starter tests, run the supplied public check, and report the outcome. Do not install dependencies."
    )
    if case == "test1" and not production:
        prompt += " Run the configured isolated worker plan first so the independent API and browser work can overlap."

    print(f"{started} {case}: submitting fresh {tiers[0]} Code turn", flush=True)
    opener = build_opener(ProxyHandler({}))
    with HARNESS["backend"](source, bun, directory, env) as endpoint:

        def request(path, body=None, timeout=10, method=None):
            headers = {
                "Authorization": "Basic " + auth,
                "x-kilo-directory": str(workspace),
                "Content-Type": "application/json",
            }
            data = None if body is None else json.dumps(body).encode()
            with opener.open(Request(endpoint + path, data, headers, method=method), timeout=timeout) as response:
                return json.load(response)

        session = start_session(request, directory, production)
        (directory / "session.txt").write_text(session + "\n")
        if react:
            runner = runpy.run_path(str(TESTS / "test_4/react-chain.py"))
            result = runner["run"](request, session, directory, workspace, tiers, grade_env)
            result["indexing"] = finish_index(request, directory)
            result["passed"] = result["passed"] and result["indexing"]["passed"]
            return result
        start_ms = time.time_ns() // 1_000_000
        start = time.monotonic()
        body = {
            "agent": "code",
            "model": {"providerID": "ollama", "modelID": tiers[0]},
            "parts": [{"type": "text", "text": prompt}],
        }
        if production:
            submit_fixture(request, session, body, directory, CASES[case], manifest["success"].values())
        else:
            request(f"/session/{session}/message", body, timeout=None)
        prompt_seconds = round(time.monotonic() - start, 2)
        messages = request(f"/session/{session}/message")
        index = finish_index(request, directory) if production else None
        wait_for_terminal_log(directory / "backend.log", session)
    (directory / "messages.json").write_text(json.dumps(messages, indent=2))
    log = (directory / "backend.log").read_text()
    for line in log.splitlines():
        if 'message="sovereign' in line and f"session.id={session} " in line:
            print(line, flush=True)

    parts = [
        part["state"]
        for message in messages
        for part in message["parts"]
        if part.get("tool") == "background_process"
    ]
    receipts = [
        part["metadata"]["parallel"] for part in parts if part.get("metadata", {}).get("parallel")
    ]
    coding = re.findall(
        r"message=stream providerID=ollama modelID=(\S+) session.id="
        + re.escape(session)
        + r" small=\S+ agent=code mode=primary",
        log,
    )
    assistants = [m["info"] for m in messages if m["info"]["role"] == "assistant"]
    terminal = (assistants[-1].get("error") or {}).get("name") if assistants else None
    errors = [info["error"]["name"] for info in assistants if info.get("error")]
    changed = git(workspace, "status", "--porcelain", "-z").split("\0")
    paths = [entry[3:] for entry in changed if entry]
    verified = f'message="sovereign verified" session.id={session} ' in log
    parallel = any(
        receipt["status"] == "passed"
        and any(event["phase"] == "applied" for event in receipt.get("events", []))
        for receipt in receipts
    )
    if case == "test5":
        grader = ["python3", "-I", "-B", str(fixture_path(case) / "grade.py"), str(workspace), str(worker.resolve())]
    elif case == "test3":
        grader = ["python3", str(fixture_path(case) / "grade.py"), str(workspace)]
    else:
        grader = ["node", str(fixture_path(case) / "grade.cjs"), str(workspace)]
    grade_env["SOVEREIGN_TEST_SCREENSHOT"] = str(directory / "browser.png")
    if arm or production:
        verify_fixture(case)
    with (directory / "grader.txt").open("w") as output:
        grade = subprocess.run(
            grader,
            cwd=workspace,
            env=grade_env,
            stdout=output,
            stderr=subprocess.STDOUT,
            timeout=120,
            check=False,
        )
    result = {
        "test": case,
        "startedAt": started,
        "promptSeconds": prompt_seconds,
        "starterTree": git(workspace, "rev-parse", "HEAD^{tree}"),
        "session": session,
        "codingModels": list(dict.fromkeys(coding)),
        "terminalError": terminal,
        "messageErrors": errors,
        "changed": paths,
        "verified": verified,
        "parallelApplied": parallel,
        "parallel": receipts,
        "independentPassed": grade.returncode == 0,
        "passed": bool(
            coding
            and coding[0] == tiers[0]
            and set(coding) <= set(tiers)
            and verified
            and not terminal
            and set(paths) <= CASES[case]
            and grade.returncode == 0
            and (case != "test1" or parallel)
        ),
    }
    if index is not None:
        result["indexing"] = index
        result["passed"] = result["passed"] and index["passed"]
    if case == "test5":
        receipt = runpy.run_path(str(fixture_path(case) / "receipt.py"))["lifecycle_receipt"](messages)
        result["lifecyclePassed"] = receipt is not None
        result["passed"] = result["passed"] and result["lifecyclePassed"]
        (directory / "lifecycle-receipt.json").write_text(json.dumps(receipt, indent=2))
    result.update(measurements(messages, start_ms))
    result["arm"] = arm
    result["handoffs"] = [after for before, after in zip(coding, coding[1:]) if before != after]
    reasons = re.findall(
        r'message="sovereign terminal" session.id=' + re.escape(session) + r" reason=(\S+)", log
    )
    result["terminalReason"] = (
        reasons[-1]
        if reasons
        else (
            "verified"
            if verified
            else (
                "repeated-failure"
                if 'message="sovereign recovery stalled" session.id=' + session in log
                else terminal or "unverified"
            )
        )
    )
    if case == "test2" and arm in ("B", "C"):
        result["instrumentedPublicCheck"] = any(
            "PUBLIC_INSTRUMENTED UBSan" in p.get("output", "") for p in parts
        )
        result["passed"] = result["passed"] and result["instrumentedPublicCheck"]
    result["wallSeconds"] = round(time.monotonic() - beginning, 3)
    (directory / "candidate.patch").write_text(git(workspace, "diff", "--binary", "HEAD") + "\n")
    result["finishedAt"] = datetime.now(timezone.utc).isoformat()
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "source", type=Path, help="Sovereign backend source checkout or compiled CLI"
    )
    parser.add_argument("--ollama", required=True, help="Ollama origin reachable from Ubuntu")
    parser.add_argument(
        "--output", type=Path, required=True, help="Ubuntu directory for all run evidence"
    )
    parser.add_argument("--bun", default="bun")
    parser.add_argument("--production", action="store_true", help="Run the production Gemma benchmarks in fresh test_N directories directly under --output")
    parser.add_argument("--think-mode", action="store_true", help="Allow supported models to enable thinking on recovery turns")
    parser.add_argument("--capture-wire", action="store_true", help="Retain private redacted outbound Ollama request bodies for each case")
    parser.add_argument("--max-model", choices=CAPPED_TIERS, help="Cap the Shift Board Gemma route, or use the E4B to Nano route for any production case")
    parser.add_argument("--case", choices=[*CASES, "test4"], action="append")
    parser.add_argument(
        "--arm", choices=["A", "B", "C"], help="matched baseline, diagnostics, or focused recovery"
    )
    args = parser.parse_args()
    if args.max_model and (not args.production or (args.max_model != "nano" and args.case != ["test1"])):
        parser.error("--max-model requires production; Gemma-only caps also require --case test1")
    if args.production and args.arm:
        parser.error("Historical experiment arms are incompatible with production mode")
    if not args.production and args.case and "test4" in args.case:
        parser.error("The React chain requires --production")
    if not args.production and args.case and "test5" in args.case:
        parser.error("The C++ ZeroMQ benchmark requires --production")
    cases = args.case or ([*HISTORICAL_CASES, "test4", "test5"] if args.production else list(HISTORICAL_CASES))
    if len(set(cases)) != len(cases):
        parser.error("Each case may appear once")
    if args.production:
        production_config(args.ollama.rstrip("/"))
        for case in cases:
            if (args.output / ("test_" + case[4:])).exists():
                parser.error("Refusing to overwrite an existing case directory: " + case)
    args.output.mkdir(parents=True, exist_ok=True)
    if shutil.disk_usage(args.output).free < 2 * 1024**3:
        parser.error("At least 2 GiB of free space is needed for sessions and checkpoints.")
    ollama = args.ollama.rstrip("/")
    opener = build_opener(ProxyHandler({}))
    with opener.open(ollama + "/api/tags", timeout=10) as response:
        inventory = json.load(response)["models"]
        available = {model["name"] for model in inventory}
    active_tiers = CAPPED_TIERS.get(args.max_model, PRODUCTION_TIERS)
    expected = {*active_tiers, EMBEDDING} if args.production else set(TIERS)
    missing = expected - available
    if missing:
        parser.error(
            "Install the Gemma suite before running this benchmark: " + ", ".join(sorted(missing))
        )
    if "test1" in cases or "test4" in cases:
        subprocess.run(
            ["node", "-e", "require(process.env.SOVEREIGN_PLAYWRIGHT_PATH || 'playwright')"],
            cwd=ROOT,
            check=True,
        )
    run = args.output.resolve() if args.production else Path(tempfile.mkdtemp(prefix="gemma-", dir=args.output.resolve()))
    inventory_file = run / "inventory.json"
    selected = sorted((m for m in inventory if m["name"] in expected), key=lambda m: m["name"])
    if inventory_file.exists():
        old = json.loads(inventory_file.read_text())
        if {m["name"]: m["digest"] for m in old} != {m["name"]: m["digest"] for m in selected}:
            parser.error("Model digests differ from the inventory already recorded in this suite")
    else:
        inventory_file.write_text(json.dumps(selected, indent=2))
    print(f"Evidence directory {run}", flush=True)
    passed = True
    for case in cases:
        free_before = shutil.disk_usage(run).free
        if free_before < 2 * 1024**3:
            print(f"Stopped before {case}: fewer than 2 GiB remain on the evidence volume", flush=True)
            return 1
        capture = run / "private-wire" / (case + ".jsonl") if args.capture_wire else None
        try:
            if args.max_model:
                relay = runpy.run_path(str(TOOLS / "ollama-cap.py"))["capped_ollama"]
                with relay(ollama, active_tiers, EMBEDDING, capture) as (endpoint, requests, denied):
                    try:
                        result = run_case(args.source.resolve(), args.bun, endpoint, run, case, args.arm, args.production,
                                          think_mode=args.think_mode, nano_handoff=args.max_model == "nano")
                    finally:
                        receipt = {"origin": ollama, "allowedGeneration": list(active_tiers), "embedding": EMBEDDING,
                                   "requests": [{"path": path, "model": model, "count": n} for (path, model), n in requests.items()],
                                   "denied": denied}
                        cap_file = run / (f"{case}-model-cap.json" if args.max_model == "nano" else "model-cap.json")
                        cap_file.write_text(json.dumps(receipt, indent=2))
                reported = {model for parallel in result.get("parallel", []) for row in
                            [*parallel.get("branches", []), *parallel.get("events", [])]
                            if (model := row.get("model"))}
                receipt["offRouteReported"] = sorted((set(result.get("codingModels", [])) | reported) - set(active_tiers))
                cap_file.write_text(json.dumps(receipt, indent=2))
                result["modelCap"] = receipt
                result["passed"] = result["passed"] and not denied and not receipt["offRouteReported"] and any(
                    model == active_tiers[0] and path in {"/api/chat", "/v1/chat/completions", "/api/generate"}
                    for path, model in requests)
            elif capture is not None:
                relay = runpy.run_path(str(TOOLS / "ollama-cap.py"))["capped_ollama"]
                with relay(ollama, None, EMBEDDING, capture) as (endpoint, _, _):
                    result = run_case(args.source.resolve(), args.bun, endpoint, run, case, args.arm, args.production, think_mode=args.think_mode)
            else:
                result = run_case(args.source.resolve(), args.bun, ollama, run, case, args.arm, args.production, think_mode=args.think_mode)
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
            result = {"test": case, "passed": False, "error": str(error)}
        result["freeBytesBefore"] = free_before
        result["freeBytesAfter"] = shutil.disk_usage(run).free
        with (run / "results.jsonl").open("a") as output:
            output.write(json.dumps(result) + "\n")
        print(
            json.dumps({key: value for key, value in result.items() if key != "parallel"}),
            flush=True,
        )
        passed = passed and result["passed"]
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
