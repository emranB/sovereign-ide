"""Extract a completed registered check and its observed loopback transcript."""

import re


def lifecycle_receipt(messages):
    for message in reversed(messages):
        if message.get("info", {}).get("role") != "assistant":
            continue
        for part in reversed(message.get("parts", [])):
            state = part.get("state", {})
            metadata = state.get("metadata", {})
            if (
                part.get("tool") != "bash"
                or state.get("status") != "completed"
                or state.get("input", {}).get("command") != "node smoke.cjs"
                or metadata.get("exit") != 0
                or "candidateCheck" in state.get("input", {})
            ):
                continue
            output = state.get("output", "")
            row = re.search(
                r"^START publisher pid=(\d+) tcp://127\.0\.0\.1:(\d+)\n"
                r"START subscriber pid=(\d+) tcp://127\.0\.0\.1:\2\n"
                r"WAIT completed publisher, subscriber\nCOLLECT subscriber transcript\n"
                r"(sensors/[a-f0-9]{6})\tfirst payload\n\4\tsecond payload with spaces\n\4\t\n"
                r"VERIFY 3 exact topics and payloads matched\n"
                r"CLEANUP processes gone; tcp://127\.0\.0\.1:\2 rebound and released(?:\n|$)",
                output,
                re.MULTILINE,
            )
            if row and row[1] != row[3] and 0 < int(row[2]) <= 65535:
                return {
                    "callID": part["callID"],
                    "topic": row[4],
                    "port": int(row[2]),
                    "publisherPID": int(row[1]),
                    "subscriberPID": int(row[3]),
                    "output": row[0],
                }
    return None
