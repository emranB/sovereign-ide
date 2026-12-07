"""Measure an exported Code session or six-turn case from its original receipts."""

import argparse
import json
from collections import defaultdict
from pathlib import Path
import re
import runpy

MEASURE = runpy.run_path(str(Path(__file__).with_name("run-ubuntu.py")))["measurements"]
MILLISECONDS = ("totalMs", "loadMs", "prefillMs", "decodeMs")


def messages(directory):
    saved = directory / "messages.json"
    if saved.is_file():
        return json.loads(saved.read_text())
    turns = sorted(directory.glob("turn-*.json"), key=lambda p: int(p.stem.split("-")[-1]))
    return [message for turn in turns for message in json.loads(turn.read_text())["messages"]]


def active_time(intervals):
    total = 0
    stop = None
    for start, end in sorted(intervals):
        total += max(0, end - max(start, stop if stop is not None else start))
        stop = max(end, stop if stop is not None else end)
    return total


def profile(history, log):
    origin = min(m["info"]["time"]["created"] for m in history)
    end = max(m["info"]["time"].get("completed", m["info"]["time"]["created"]) for m in history)
    tool_times = defaultdict(list)
    checks = []
    timings = defaultdict(list)
    edits = []
    receipts = []
    for message in history:
        for part in message["parts"]:
            if part.get("type") != "tool":
                continue
            state = part["state"]
            clock = state.get("time", {})
            if not all(isinstance(clock.get(key), int) for key in ("start", "end")):
                continue
            interval = clock["start"], clock["end"]
            tool = part["tool"]
            tool_times[tool].append(interval)
            receipts.append((clock["end"], tool, state))
            for event in state.get("metadata", {}).get("parallel", {}).get("events", []):
                if event["phase"] == "generation-timing":
                    timings[(event.get("model"), "isolated")].append(event["timing"])
                elif event["phase"] == "check-output":
                    checks.append(
                        {
                            "name": event.get("reason"),
                            "source": "isolated",
                            "passed": event.get("passed"),
                            "elapsedMs": event.get("elapsedMs"),
                            "reused": False,
                        }
                    )
    for line in log.splitlines():
        if "service=ollama-timing " not in line:
            continue
        fields = dict(re.findall(r"(\w+)=([^\s]+)", line))
        values = {key: float(fields[key]) for key in MILLISECONDS if key in fields}
        timings[(fields.get("model"), "native")].append(values)

    open_failures = {}
    repairs = []
    verified = []
    for when, tool, state in sorted(receipts, key=lambda row: row[0]):
        if state["status"] != "completed":
            continue
        meta = state.get("metadata", {})
        if (
            tool in ("edit", "write", "multiedit", "apply_patch")
            and not meta.get("unchanged")
            and not state.get("output", "").startswith(("No change.", "Repeated write skipped."))
        ) or state.get("title") == "Verified parallel changes applied":
            edits.append(when)
        for check in meta.get("checks", []):
            name = check["name"]
            checks.append(
                {
                    "name": name,
                    "source": "project",
                    "passed": check["passed"],
                    "elapsedMs": check.get("elapsedMs"),
                    "reused": bool(check.get("reused")),
                }
            )
            if not check["passed"]:
                open_failures.setdefault(name, when)
            elif name in open_failures and any(open_failures[name] < edit <= when for edit in edits):
                repairs.append({"check": name, "failureToVerifiedRepairMs": when - open_failures.pop(name)})
        if state.get("title") == "Project verification passed":
            verified.append(when)
    tokens = MEASURE(history, origin)
    models = []
    for (model, mode), rows in timings.items():
        item = {"model": model, "source": mode, "requests": len(rows)}
        for key in MILLISECONDS:
            values = [r[key] for r in rows if isinstance(r.get(key), (int, float))]
            item[key] = round(sum(values), 3) if values else None
            item[key + "Samples"] = len(values)
        models.append(item)
    end = max(end, *(r[0] for r in receipts)) if receipts else end
    return {
        "spanMs": end - origin,
        "modelTiming": models or None,
        "toolActiveMs": active_time([i for intervals in tool_times.values() for i in intervals]),
        "tools": {
            key: {
                "calls": len(values),
                "activeMs": active_time(values),
                "sumMs": sum(b - a for a, b in values),
            }
            for key, values in tool_times.items()
        },
        "checks": checks,
        "repairs": repairs,
        "unresolvedChecks": sorted(open_failures),
        "firstObservedEditedBuildableSeconds": tokens["firstObservedEditedBuildableSeconds"],
        "verifiedFinishMs": (
            verified[-1] - origin
            if verified and (not edits or verified[-1] >= edits[-1]) and not open_failures
            else None
        ),
        "codingAndSummaryByTier": tokens["codingAndSummaryByTier"],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("case", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    history = messages(args.case)
    if not history:
        parser.error("No exported messages or per-turn receipts in case directory")
    result = profile(history, (args.case / "backend.log").read_text())
    data = json.dumps(result, indent=2) + "\n"
    if args.output:
        args.output.write_text(data)
    else:
        print(data, end="")


if __name__ == "__main__":
    main()
