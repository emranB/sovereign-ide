"""Grade actual multipart traffic, lifecycle commands, and cleanup against independent observations."""

from pathlib import Path
import json
import os
import secrets
import socket
import subprocess
import tempfile
import time

ROOT = Path.cwd()


def call(args, **kwargs):
    return subprocess.run(
        [str(item) for item in args],
        capture_output=True,
        text=True,
        timeout=35,
        **kwargs,
    )


def command(state, script, *args, success=True):
    r = call(["/bin/sh", ROOT / script, *args, "--state", state])
    if (r.returncode == 0) != success:
        raise RuntimeError(
            f"{script} {args}: exit {r.returncode}\n{r.stdout}{r.stderr}"
        )
    return r.stdout


def port_free(port):
    with socket.socket() as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("127.0.0.1", port))
        sock.listen(1)


def recorded_alive(r):
    try:
        fields = Path(f"/proc/{r['pid']}/stat").read_text().rsplit(")", 1)[1].split()
        return fields[0] != "Z" and fields[19] == r["birth"]
    except FileNotFoundError:
        return False


def check_clean(state):
    meta = json.loads((state / "run.json").read_text())
    for _ in range(2):
        command(state, "cleanup.sh")
        if any(recorded_alive(child) for child in meta["children"].values()):
            raise AssertionError("Cleanup left a recorded process running")
        port_free(meta["port"])


with tempfile.TemporaryDirectory(prefix="exchange-grade-") as tmp:
    tmp = Path(tmp)
    oracle = tmp / "oracle"
    built = call(
        [
            "g++",
            "-std=c++17",
            "-O1",
            "-I",
            ROOT / "deps",
            "/run/oracle.cpp",
            ROOT / "deps/libzmq.a",
            "-pthread",
            "-o",
            oracle,
        ]
    )
    if built.returncode:
        raise RuntimeError(built.stderr)
    for mode in (
        "both",
        "subscriber-first",
        "publisher-first",
        "publisher",
        "subscriber",
        "short",
        "extra",
        "pending",
    ):
        state = tmp / mode
        token = secrets.token_hex(5)
        topic = "unit/" + token
        data = [
            (topic + ".x", "near miss"),
            (topic, "reading " + token),
            (topic, ""),
            ("other", "not " + token),
            (topic, "µ:" + token),
        ]
        expected = "".join(t + "\t" + p + "\n" for t, p in data if t == topic)
        wire = "".join(t + "\t" + p + "\n" for t, p in data)
        feed = tmp / (mode + ".tsv")
        feed.write_text(wire)
        first = {
            "short": "subscriber",
            "extra": "subscriber",
            "pending": "publisher",
            "subscriber-first": "subscriber",
            "publisher-first": "publisher",
        }.get(mode, mode)
        try:
            command(state, "run.sh", "start", first, "--topic", topic, "--feed", feed)
            meta = json.loads((state / "run.json").read_text())
            port = meta["port"]
            if mode in ("short", "extra"):
                # Subsequent valid messages let a receiver that ignores malformed input finish successfully.
                r = call([oracle, "publisher", port, topic, mode], input=wire)
                if r.returncode:
                    raise AssertionError("Independent publisher failed: " + r.stderr)
                command(state, "run.sh", "wait", "--timeout", "12", success=False)
                status = state / "subscriber.status"
                if not status.exists() or status.read_text().strip() != "1":
                    raise AssertionError("Malformed input did not fail the subscriber")
            elif mode == "pending":
                stop = time.monotonic() + 3
                while (
                    not (state / "publisher.ready").exists() and time.monotonic() < stop
                ):
                    time.sleep(0.02)
                if not (state / "publisher.ready").exists() or not recorded_alive(
                    meta["children"]["publisher"]
                ):
                    raise AssertionError("Publisher did not stay ready for its peer")
                command(state, "run.sh", "wait", "--timeout", "0.15", success=False)
                with subprocess.Popen(["/bin/sleep", "10"]) as sentinel:
                    try:
                        outsider = dict(meta["children"]["publisher"])
                        outsider["pid"] = sentinel.pid
                        outsider["birth"] = (
                            Path(f"/proc/{sentinel.pid}/stat")
                            .read_text()
                            .rsplit(")", 1)[1]
                            .split()[19]
                        )
                        meta["children"]["subscriber"] = outsider
                        (state / "run.json").write_text(json.dumps(meta))
                        command(state, "cleanup.sh")
                        if sentinel.poll() is not None:
                            raise AssertionError(
                                "Cleanup signalled an unrelated process"
                            )
                        del meta["children"]["subscriber"]
                        (state / "run.json").write_text(json.dumps(meta))
                    finally:
                        sentinel.terminate()
            else:
                if mode.endswith("-first"):
                    command(
                        state,
                        "run.sh",
                        "start",
                        "publisher" if first == "subscriber" else "subscriber",
                    )
                elif mode == "publisher":
                    incoming = [(t, p) for t, p in data if t.startswith(topic)]
                    r = call([oracle, "subscriber", port, topic, len(incoming)])
                    if r.returncode or r.stdout != "".join(
                        t + "\t" + p + "\n" for t, p in incoming
                    ):
                        raise AssertionError(
                            "Publisher did not interoperate: " + r.stderr
                        )
                elif mode == "subscriber":
                    r = call([oracle, "publisher", port, topic, 0], input=wire)
                    if r.returncode:
                        raise AssertionError(
                            "Independent publisher failed: " + r.stderr
                        )
                command(state, "run.sh", "wait", "--timeout", "12")
                if mode != "publisher":
                    actual = command(state, "run.sh", "collect")
                    if actual != expected:
                        raise AssertionError(
                            f"Independent transcript mismatch: {actual!r}"
                        )
                    command(state, "run.sh", "verify")
                    for corrupt in (
                        expected.replace(topic, topic + ".bad", 1),
                        expected + "extra\tbad\n",
                        expected.replace("reading " + token, "wrong payload", 1),
                    ):
                        (state / "received.tsv").write_text(corrupt)
                        command(state, "run.sh", "verify", success=False)
                    (state / "received.tsv").write_text(expected)
        finally:
            if (state / "run.json").exists():
                check_clean(state)
        print("PASS", mode, "real wire, exit, cleanup and rebind", flush=True)
