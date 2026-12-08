"""Exercise the installed Ubuntu systemd worker through its real private socket."""

import argparse
import json
import os
import socket
import stat
import struct
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("socket", type=Path)
address = parser.parse_args().socket
info = address.stat()
assert stat.S_ISSOCK(info.st_mode) and info.st_uid == os.getuid() and info.st_mode & 0o077 == 0


def call(req, entries=()):
    with socket.socket(socket.AF_UNIX) as conn:
        conn.settimeout(10)
        conn.connect(str(address))
        with conn.makefile("rb") as source:
            lines = [req, *entries, []]
            conn.sendall(b"".join(json.dumps(i).encode() + b"\n" for i in lines))
            parts = []
            while True:
                (size,) = struct.unpack("!I", source.read(4))
                if not size:
                    return struct.unpack("!I", source.read(4))[0], b"".join(parts)
                assert size <= 65536
                parts.append(source.read(size))


valid = {"op": "bash", "command": "pwd"}
assert call(valid) == (0, b"/workspace\n")
for cwd in ("/workspace/tests/some session", "/home/model/projects/nested", "/tmp/test project"):
    request = {
        "op": "bash",
        "projectedCwd": cwd,
        "command": 'pwd && test -f marker && test -f "$PWD/marker" && test ! -e /etc/passwd',
    }
    assert call(request, [["marker", 0, False]]) == (0, (cwd + "\n").encode())

for request, entries in (
    *(
        (dict(valid, projectedCwd=bad), [])
        for bad in (
            "/",
            "/usr/bin",
            "/proc/self/fd/3",
            "/etc",
            "/tmp",
            "/dev",
            "/run/x",
            "/a/../usr",
            "/a/./b",
            "//tmp/a",
            "relative",
            "/a/",
            "/a\nb",
            7,
        )
    ),
    (dict(valid, source="/etc"), []),
    (dict(valid, executable="/bin/bash"), []),
    (dict(valid, env={"PATH": "/tmp"}), []),
    (dict(valid, bwrap=["--bind", "/", "/"]), []),
    ({"op": "exec", "command": "pwd"}, []),
    (valid, [["../outside", 0, False]]),
    (valid, [["/etc/passwd", 0, False]]),
    (valid, [["alias", "symlink", "/etc"]]),
    (valid, [["large", 2**31, False]]),
):
    code, output = call(request, entries)
    assert code == 125 and b"Workspace confinement failed" in output, (code, output)
assert call(valid) == (0, b"/workspace\n")
print(
    "Real worker passed socket permissions, confined execution, malformed requests, path rejection and recovery."
)
