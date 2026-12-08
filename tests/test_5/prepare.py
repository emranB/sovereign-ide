"""Build the exact upstream checkout into an isolated, reusable stage."""

import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
PIN = "622fc6dde99ee172ebaa9c8628d85a7a1995a21d"
OPTIONS = [
    "-DBUILD_SHARED=OFF",
    "-DBUILD_STATIC=ON",
    "-DBUILD_TESTS=OFF",
    "-DWITH_PERF_TOOL=OFF",
    "-DWITH_DOC=OFF",
    "-DWITH_DOCS=OFF",
    "-DWITH_LIBBSD=OFF",
    "-DWITH_LIBSODIUM=OFF",
    "-DWITH_TLS=OFF",
    "-DZMQ_HAVE_IFADDRS:BOOL=OFF",
    "-DENABLE_WS=OFF",
    "-DENABLE_DRAFTS=OFF",
    "-DCMAKE_BUILD_TYPE=Release",
]


def digest(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()


def prepare(cache):
    source = HERE / "libzmq"
    expected = subprocess.check_output(
        ["git", "-C", HERE, "rev-parse", "HEAD:tests/test_5/libzmq"], text=True
    ).strip()
    if expected != PIN:
        raise RuntimeError("The benchmark's source pin differs from its Git submodule")
    if not (source / ".git").exists():
        subprocess.run(
            [
                "git",
                "-C",
                HERE,
                "submodule",
                "update",
                "--init",
                "--depth",
                "1",
                "--",
                "libzmq",
            ],
            check=True,
        )
    if subprocess.check_output(
        ["git", "-C", source, "rev-parse", "HEAD"], text=True
    ).strip() != PIN or subprocess.check_output(
        ["git", "-C", source, "status", "--porcelain", "--untracked-files=all"]
    ):
        raise RuntimeError(
            "The upstream source checkout differs from the pinned commit"
        )
    compiler = subprocess.check_output(["g++", "--version"], text=True).splitlines()[0]
    # Normalize __FILE__ and compiler paths across fresh source/build locations.
    prefix_maps = (
        "-ffile-prefix-map={source}=libzmq -ffile-prefix-map={build}=libzmq-build"
    )
    key = hashlib.sha256(
        json.dumps([PIN, OPTIONS, prefix_maps, compiler, os.uname().machine]).encode()
    ).hexdigest()[:20]
    cache.mkdir(parents=True, exist_ok=True)
    stage = cache / key
    with (cache / "build.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not stage.exists():
            with tempfile.TemporaryDirectory(dir=cache) as tmp:
                build = Path(tmp) / "build"
                flags = prefix_maps.format(source=source, build=build)
                subprocess.run(
                    [
                        "cmake",
                        "-S",
                        source,
                        "-B",
                        build,
                        *OPTIONS,
                        "-DCMAKE_C_FLAGS=" + flags,
                        "-DCMAKE_CXX_FLAGS=" + flags,
                    ],
                    check=True,
                )
                subprocess.run(
                    [
                        "cmake",
                        "--build",
                        build,
                        "--target",
                        "libzmq-static",
                        "--parallel",
                        "4",
                    ],
                    check=True,
                )
                product = Path(tmp) / "stage"
                product.mkdir()
                shutil.copy2(next(build.rglob("libzmq.a")), product / "libzmq.a")
                shutil.copy2(source / "include/zmq.h", product / "zmq.h")
                receipt = {
                    "upstream": "https://github.com/zeromq/libzmq.git",
                    "tag": "v4.3.5",
                    "commit": PIN,
                    "compiler": compiler,
                    "options": OPTIONS,
                    "compilerPathMaps": prefix_maps,
                    "sha256": {n: digest(product / n) for n in ("libzmq.a", "zmq.h")},
                }
                (product / "source.json").write_text(
                    json.dumps(receipt, indent=2) + "\n"
                )
                product.rename(stage)
        r = json.loads((stage / "source.json").read_text())
        if (
            r["commit"] != PIN
            or r["options"] != OPTIONS
            or r.get("compilerPathMaps") != prefix_maps
            or r["compiler"] != compiler
            or any(digest(stage / n) != r["sha256"][n] for n in ("libzmq.a", "zmq.h"))
            or digest(source / "include/zmq.h") != r["sha256"]["zmq.h"]
        ):
            raise RuntimeError("Cached ZeroMQ build verification failed")
    return stage


if __name__ == "__main__":
    print(prepare(Path(sys.argv[1])))
