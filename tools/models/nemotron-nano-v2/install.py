"""Restore the qualified Nemotron Nano v2 template on Ollama 0.40.21.

Run python3 tools/models/nemotron-nano-v2/install.py on the Ubuntu deployment
after importing bartowski's NVIDIA-Nemotron-Nano-9B-v2 Q4_K_M GGUF. The
container must contain the exact weight blob listed in manifest.json. Ollama
0.40.21 auto-selects the incompatible Nemotron-3 renderer on "ollama create",
so install this small manifest and use Ollama's copy command to publish it.
"""

import argparse
import hashlib
import json
from pathlib import Path
import subprocess
from uuid import uuid4


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--container", default="sovereign-ide-ollama-1")
parser.add_argument("--tag", default="9b-v2-q4_K_M", choices=["9b-v2-q4_K_M", "restore-check"])
args = parser.parse_args()
prefix = ["docker", "exec", args.container]
package = Path(__file__).resolve().parent
store = "/root/.ollama/models"
tags = store + "/manifests-v2/ollama.com/library/nemotron-nano"
model = "nemotron-nano:"
raw = (package / "manifest.json").read_bytes()
manifest = json.loads(raw)


def run(*cmd, **options):
    return subprocess.run([*prefix, *cmd], check=True, **options)


def contents(path):
    if subprocess.run([*prefix, "test", "-f", path]).returncode == 1:
        return None
    return run("cat", path, stdout=subprocess.PIPE).stdout


def atomic_copy(data, target):
    pending = target + ".tmp-" + uuid4().hex
    try:
        subprocess.run(
            ["docker", "exec", "-i", args.container, "sh", "-c", 'umask 022; cat > "$1"', "sh", pending],
            input=data,
            check=True,
        )
        run("mv", pending, target)
    finally:
        run("rm", "-f", pending)


for layer in [manifest["config"], *manifest["layers"]]:
    filename = store + "/blobs/" + layer["digest"].replace(":", "-")
    kind = layer["mediaType"].split(".")[-1]
    if kind == "model":
        size = int(run("stat", "-c", "%s", filename, stdout=subprocess.PIPE).stdout)
        if size != layer["size"]:
            raise SystemExit("Weight blob size differs from the qualified GGUF.")
        continue
    local = {"v1+json": "config.json", "template": "template.gotmpl", "params": "parameters.json"}[kind]
    data = (package / local).read_bytes().replace(b"\r\n", b"\n")
    if "sha256:" + hashlib.sha256(data).hexdigest() != layer["digest"]:
        raise SystemExit("Package checksum mismatch for " + local)
    if contents(filename) != data:
        atomic_copy(data, filename)

target = tags + "/" + args.tag
existing = contents(target)
if existing != raw:
    if existing is not None:
        if (
            hashlib.sha256(existing).hexdigest()
            != "b1066467b580f048ef2b3f15890c78f3a1907c8a283f80c6933bc4836aa66ebe"
        ):
            raise SystemExit("Destination already contains a different custom package.")
        backup = contents(target + "-original")
        if backup is None:
            run("ollama", "cp", model + args.tag, model + args.tag + "-original")
        elif backup != existing:
            raise SystemExit("Original backup tag contains different metadata.")
    run("mkdir", "-p", tags)
    # Use a unique staging name, publish with the Ollama API, then remove it.
    stage = "template-install-" + uuid4().hex
    atomic_copy(raw, tags + "/" + stage)
    try:
        run("ollama", "cp", model + stage, model + args.tag)
    finally:
        run("ollama", "rm", model + stage)
shown = run("ollama", "show", model + args.tag, stdout=subprocess.PIPE).stdout.decode()
if "go_template" not in shown.split():
    raise SystemExit("The active runtime did not select the packaged Go template.")
print(model + args.tag + " uses the qualified Go template.")
