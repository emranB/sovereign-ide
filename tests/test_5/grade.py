"""Run the independent grader using the qualified worker's private namespace and syscall rules."""

import importlib.util
import os
from pathlib import Path
import subprocess
import sys

case = Path(__file__).resolve().parent
workspace = Path(sys.argv[1]).resolve()
runtime = Path(sys.argv[2]).resolve()
spec = importlib.util.spec_from_file_location(
    "qualified_workspace", runtime / "workspace.py"
)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
policy = worker.filter_fd(network=True)
fd = os.open(workspace, os.O_RDONLY | os.O_DIRECTORY)
try:
    extra = [
        "--ro-bind",
        "/usr/include",
        "/usr/include",
        "--ro-bind",
        str(case / "grade_inner.py"),
        "/run/grade.py",
        "--ro-bind",
        str(case / "oracle.cpp"),
        "/run/oracle.cpp",
    ]
    cmd = worker.launch(
        {"op": "verify", "projectedCwd": "/workspace"},
        fd,
        str(runtime / "bwrap"),
        str(runtime / "rg"),
        policy,
        argv=["/usr/bin/python3", "-I", "-B", "/run/grade.py"],
        runtime=extra,
    )
    sys.exit(subprocess.run(cmd, pass_fds=(fd, policy), timeout=95).returncode)
finally:
    os.close(fd)
    os.close(policy)
