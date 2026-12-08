"""Run the full public exchange and print its observed lifecycle receipts."""

from pathlib import Path
import secrets
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent
with tempfile.TemporaryDirectory(prefix="exchange-public-") as tmp:
    state = Path(tmp) / "state"
    feed = Path(tmp) / "feed.tsv"
    topic = "sensors/" + secrets.token_hex(3)
    feed.write_text(
        f"other\tnot subscribed\n{topic}\tfirst payload\n{topic}.debug\tprefix decoy\n{topic}\tsecond payload with spaces\n{topic}\t\n"
    )

    def run(script, *arguments):
        subprocess.run(
            ["sh", ROOT / script, *arguments, "--state", state], check=True, timeout=40
        )

    try:
        run("run.sh", "start", "both", "--topic", topic, "--feed", feed)
        run("run.sh", "wait", "--timeout", "12")
        print("COLLECT subscriber transcript", flush=True)
        run("run.sh", "collect")
        run("run.sh", "verify")
    finally:
        if (state / "run.json").exists():
            run("cleanup.sh")
