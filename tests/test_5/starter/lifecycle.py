"""Manage one private, loopback-only benchmark exchange on Linux."""

import argparse
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parent
ROLES = ("publisher", "subscriber")


def records(path):
    rows = []
    for line in path.read_text().splitlines():
        topic, sep, payload = line.partition("\t")
        if not sep or not topic:
            raise ValueError("Each feed record needs a topic, a tab, and its payload")
        rows.append((topic, payload))
    return rows


def port_number(port=0):
    with socket.socket() as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("127.0.0.1", port))
        sock.listen(1)
        return sock.getsockname()[1]


def atomic_json(path, data):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(data) + "\n")
    temp.replace(path)


def identity(pid):
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        if fields[0] == "Z":
            return None
        return fields[19]
    except (FileNotFoundError, ProcessLookupError):
        return None


def is_owned(state, role, meta):
    r = meta["children"].get(role)
    if not r or identity(r["pid"]) != r["birth"]:
        return False
    try:
        args = Path(f"/proc/{r['pid']}/cmdline").read_bytes().split(b"\0")
        exe = Path(f"/proc/{r['pid']}/exe").stat()
    except (FileNotFoundError, ProcessLookupError):
        return False
    # Reuse of a PID or unrelated state-file contents never authorizes a signal.
    return (
        args == [os.fsencode(x) for x in r["argv"]] + [b""]
        and r["argv"][:3] == [str(state / "exchange"), role, str(state)]
        and r["argv"][-1] == meta["token"]
        and (exe.st_dev, exe.st_ino) == tuple(meta["binary"])
    )


def build(state):
    deps = ROOT / "deps"
    receipt = json.loads((deps / "source.json").read_text())
    for name in ("zmq.h", "libzmq.a"):
        if (
            hashlib.sha256((deps / name).read_bytes()).hexdigest()
            != receipt["sha256"][name]
        ):
            raise ValueError(f"Source-built dependency hash mismatch: {name}")
    subprocess.run(
        [
            "g++",
            "-std=c++17",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-O1",
            str(ROOT / "peer.cpp"),
            str(ROOT / "exchange.cpp"),
            str(deps / "libzmq.a"),
            "-pthread",
            "-o",
            str(state / "exchange"),
        ],
        check=True,
        timeout=30,
    )
    needed = subprocess.check_output(["readelf", "-d", state / "exchange"], text=True)
    if any("NEEDED" in l and "libzmq" in l for l in needed.splitlines()):
        raise ValueError("Executable linked to an external ZeroMQ library")


def start(args, state, manifest):
    if manifest.exists():
        meta = json.loads(manifest.read_text())
        if (
            meta["cleaned"]
            or (args.topic is not None and args.topic != meta["topic"])
            or (args.port and args.port != meta["port"])
        ):
            raise ValueError("Run configuration changed or this run was cleaned")
        if args.feed and args.feed.read_bytes() != (state / "feed.tsv").read_bytes():
            raise ValueError("Run feed changed")
    else:
        if (
            args.feed is None
            or not args.topic
            or any(c in args.topic for c in "\t\r\n")
        ):
            raise ValueError("A fresh start requires --feed and --topic")
        if any(path.name != "lock" for path in state.iterdir()):
            raise ValueError("A fresh run requires an empty state directory")
        values = records(args.feed)
        count = sum(t == args.topic for t, _ in values)
        if not count:
            raise ValueError("No requested topic in the supplied feed")
        port = port_number(args.port or 0)
        build(state)
        (state / "feed.tsv").write_bytes(args.feed.read_bytes())
        exe = (state / "exchange").stat()
        meta = {
            "port": port,
            "topic": args.topic,
            "count": count,
            "token": secrets.token_hex(16),
            "binary": [exe.st_dev, exe.st_ino],
            "children": {},
            "cleaned": False,
        }
        atomic_json(manifest, meta)
    roles = ROLES if args.role == "both" else (args.role,)
    if any(role in meta["children"] for role in roles):
        raise ValueError("Requested role was already started")
    for role in roles:
        cmd = [
            str(state / "exchange"),
            role,
            str(state),
            str(meta["port"]),
            meta["topic"],
            str(meta["count"]),
            "run",
            meta["token"],
        ]
        with (state / (role + ".log")).open("wb") as log:
            child = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=log,
                start_new_session=True,
            )
        meta["children"][role] = {
            "pid": child.pid,
            "birth": identity(child.pid),
            "argv": cmd,
        }
        atomic_json(manifest, meta)
        print(
            f"START {role} pid={child.pid} tcp://127.0.0.1:{meta['port']}", flush=True
        )


def stop(state, meta):
    for role, info in meta["children"].items():
        if not is_owned(state, role, meta):
            continue
        try:
            with contextlib.ExitStack() as stack:
                fd = os.pidfd_open(info["pid"])
                stack.callback(os.close, fd)
                if is_owned(state, role, meta):
                    signal.pidfd_send_signal(fd, signal.SIGTERM)
                until = time.monotonic() + 1.5
                while is_owned(state, role, meta) and time.monotonic() < until:
                    time.sleep(0.025)
                if is_owned(state, role, meta):
                    signal.pidfd_send_signal(fd, signal.SIGKILL)
        except ProcessLookupError:
            pass
    until = time.monotonic() + 2
    while (
        any(is_owned(state, r, meta) for r in meta["children"])
        and time.monotonic() < until
    ):
        time.sleep(0.025)
    if any(is_owned(state, r, meta) for r in meta["children"]):
        raise RuntimeError("A recorded process is still running")
    port_number(meta["port"])
    meta["cleaned"] = True
    atomic_json(state / "run.json", meta)
    print(
        f"CLEANUP processes gone; tcp://127.0.0.1:{meta['port']} rebound and released"
    )


def main():
    p = argparse.ArgumentParser()
    p.add_argument("action", choices=("start", "wait", "collect", "verify", "cleanup"))
    p.add_argument("role", nargs="?", choices=(*ROLES, "both"))
    p.add_argument("--state", type=Path, required=True)
    p.add_argument("--feed", type=Path)
    p.add_argument("--topic")
    p.add_argument("--port", type=int)
    p.add_argument("--timeout", type=float, default=10)
    a = p.parse_args()
    if (a.action == "start") != bool(a.role) or not 0 < a.timeout <= 30:
        p.error(
            "start requires a role and the timeout must be between 0 and 30 seconds"
        )
    state = a.state.absolute()
    if state != state.resolve():
        raise ValueError("Use an ordinary private state directory")
    if a.action == "start":
        state.mkdir(mode=0o700, parents=False, exist_ok=True)
    if (
        not state.is_dir()
        or state.stat().st_uid != os.getuid()
        or state.stat().st_mode & 0o077
    ):
        raise ValueError("The run requires a private, caller-owned directory")
    manifest = state / "run.json"
    if a.action != "start" and not manifest.is_file():
        raise ValueError("No recorded run")
    if (state / "lock").is_symlink():
        raise ValueError("Invalid state lock")
    with (state / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if a.action == "start":
            return start(a, state, manifest)
        if not manifest.is_file():
            raise ValueError("No recorded run")
        meta = json.loads(manifest.read_text())
        if a.action == "cleanup":
            return stop(state, meta)
    if a.action == "wait":
        due = time.monotonic() + a.timeout
        for role in meta["children"]:
            status = state / (role + ".status")
            while not status.exists() or is_owned(state, role, meta):
                if not is_owned(state, role, meta) and not status.exists():
                    raise RuntimeError(f"{role} exited without a completion receipt")
                if time.monotonic() >= due:
                    raise TimeoutError(f"Timed out waiting for {role}")
                time.sleep(0.03)
            if status.read_text().strip() != "0":
                raise RuntimeError(
                    (state / (role + ".log")).read_text()[-1200:] or f"{role} failed"
                )
        print("WAIT completed " + ", ".join(meta["children"]))
    else:
        actual = records(state / "received.tsv")
        if a.action == "collect":
            for topic, payload in actual:
                print(f"{topic}\t{payload}")
        else:
            expected = [r for r in records(state / "feed.tsv") if r[0] == meta["topic"]]
            if actual != expected:
                raise ValueError(
                    f"Subscriber transcript mismatch: expected {expected!r}, got {actual!r}"
                )
            print(f"VERIFY {len(expected)} exact topics and payloads matched")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
