"""Private, per-case receipts for JSON requests forwarded by the benchmark Ollama relay."""
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import stat
from threading import Lock

SECRET_KEY = re.compile(r"authorization|cookie|password|passwd|private.?key|api.?key|access.?key|client.?secret|(?:^|[_-])secret(?:$|[_-])|(?:access|refresh|auth|bearer|session)[_-]?token|^token$|[_-]token$", re.I)
ASSIGNMENT = re.compile(r"""(?ix)(\b[\w-]*(?:password|passwd|api[_-]?key|client[_-]?secret|secret|token)\b["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;&}\]]+)""")
CREDENTIAL = re.compile(r"(?i)\b(Bearer|Basic)\s+[a-z0-9_.+/=:-]+")
PEM = re.compile(r"-----BEGIN [^-]*PRIVATE KEY-----.*?-----END [^-]*PRIVATE KEY-----", re.S)
TOKEN = re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b")
MARK = "[REDACTED]"


def scrub(value, known):
    if isinstance(value, list):
        return [scrub(v, known) for v in value]
    if isinstance(value, dict):
        name = Path(str(value.get("path", value.get("filePath", "")))).name.lower()
        sensitive_file = name == ".env" or name.startswith(".env.") or name in {".npmrc", ".netrc", "id_rsa", "id_ed25519"} or name.endswith((".pem", ".p12", ".key"))
        return {k: MARK if (SECRET_KEY.search(k) or k.lower() in {"headers", "images", "image_url", "input_audio"}
                            or sensitive_file and k in {"content", "text", "before", "after", "oldString", "newString"})
                else scrub(v, known) for k, v in value.items()}
    if not isinstance(value, str):
        return value
    # Worker tasks and OpenAI tool arguments carry structured JSON inside strings.
    # Preserve their original serialization unless a field actually needs redaction.
    if value.lstrip().startswith(("{", "[")):
        try:
            original = json.loads(value)
        except ValueError:
            pass
        else:
            clean = scrub(original, known)
            if clean != original:
                return json.dumps(clean, ensure_ascii=False)
    for secret in known:
        value = value.replace(secret, MARK)
    value = re.sub(r"(?im)^([ \t]*(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key):)[^\n]*", r"\1 [REDACTED]", value)
    value = PEM.sub(MARK, value)
    value = CREDENTIAL.sub(lambda m: m[1] + " " + MARK, value)
    value = re.sub(r"(https?://)[^/\s:@]+:[^/\s@]+@", r"\1[REDACTED]@", value)
    return TOKEN.sub(MARK, ASSIGNMENT.sub(lambda m: m[1] + MARK, value))


class WireReceipt:
    def __init__(self, file):
        directory = file.parent
        directory.mkdir(mode=0o700, exist_ok=True)
        mode = directory.lstat().st_mode
        if not stat.S_ISDIR(mode) or stat.S_IMODE(mode) & 0o077 or directory.stat().st_uid != os.getuid():
            raise ValueError("Wire receipts require an owner-only directory")
        fd = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        self.stream = os.fdopen(fd, "w", encoding="utf-8")
        self.lock = Lock()
        self.sequence = 0
        self.known = {v for k, v in os.environ.items() if SECRET_KEY.search(k) and len(v) >= 6}

    def sent(self, method, path, payload, data, auth):
        known = self.known | {v for v in (auth, auth.partition(" ")[2]) if len(v) >= 6}
        with self.lock:
            self.sequence += 1
            row = {"sequence": self.sequence, "sentUtc": datetime.now(timezone.utc).isoformat(), "method": method, "path": path}
            if payload is not None:
                row.update(bodySha256=hashlib.sha256(payload).hexdigest(), bodyBytes=len(payload))
            if path in {"/api/chat", "/api/generate", "/v1/chat/completions", "/v1/completions", "/v1/responses"}:
                row["generation"] = scrub(data, known)
            elif data is not None:
                row["model"] = scrub(data.get("model", data.get("name")), known)
            self.stream.write(json.dumps(row, ensure_ascii=False) + "\n")
            self.stream.flush()
