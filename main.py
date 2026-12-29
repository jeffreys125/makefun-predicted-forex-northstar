"""Northstar Forex Calm — sandbox entrypoint (revised).

Copies the signed bind receipt PREDICTED.json from the repository root
into /output/PREDICTED.json after validating its shape. Nothing else
written here is scored. The live paper bot lives in node/bot.mjs and is
unchanged by this revision; this file only proves the bind is intact.

Validation is deliberately strict: a malformed bind must fail loudly
in the sandbox instead of silently copying a bad receipt.
"""

from __future__ import annotations

import base64
import json
import os
import re
import sys
import tempfile
from pathlib import Path

# The bind nonce is lowercase unpadded RFC 4648 base32 (see
# competition.yaml: mf1: + first 40 chars of base32(sha256(...))).
# An earlier draft of this file wrongly demanded uppercase and rejected
# the real receipt — fixed here, verified against PREDICTED.json.
BIND_NONCE_RE = re.compile(r"^mf1:[a-z2-7]{40}$")
BASE32_ALPHABET = set("abcdefghijklmnopqrstuvwxyz234567")


def _fail(message: str) -> int:
    print(f"main.py: error: {message}", file=sys.stderr)
    return 1


def _load_bind(bot_dir: Path) -> dict:
    source = bot_dir / "PREDICTED.json"
    if not source.is_file():
        raise FileNotFoundError(f"PREDICTED.json not found at {source}")
    raw = source.read_bytes()
    if len(raw) > 16_384:
        raise ValueError(f"PREDICTED.json is {len(raw)} bytes, over the 16 KiB limit")
    data = json.loads(raw.decode("utf-8"))
    if not isinstance(data, dict):
        raise ValueError("PREDICTED.json must be a JSON object")
    return data


def _check_bind_nonce(nonce: str) -> None:
    if not isinstance(nonce, str) or not BIND_NONCE_RE.match(nonce):
        raise ValueError("order.client_order_id must look like mf1:<40-char base32>")
    body = nonce[4:]
    if any(ch not in BASE32_ALPHABET for ch in body):
        raise ValueError("bind nonce contains characters outside RFC 4648 base32")
    # Round-trip through the decoder so a visually-valid but un-decodable
    # nonce cannot slip through (b32decode takes uppercase input).
    padded = body.upper() + "=" * ((8 - len(body) % 8) % 8)
    base64.b32decode(padded)


def _check_order(order: object) -> None:
    if not isinstance(order, dict):
        raise ValueError("PREDICTED.json 'order' must be an object")
    for field in ("client_order_id", "symbol", "side", "type"):
        if not isinstance(order.get(field), str) or not order[field]:
            raise ValueError(f"PREDICTED.json order.{field} must be a non-empty string")
    _check_bind_nonce(order["client_order_id"])
    if order["symbol"] != "BTC-USD":
        raise ValueError("bind order must rest on BTC-USD (far-below-touch, never fills)")
    if order["side"] != "buy" or order["type"] != "limit":
        raise ValueError("bind order must be a resting limit buy")


def _check_receipt(receipt: object) -> None:
    if not isinstance(receipt, dict):
        raise ValueError("PREDICTED.json 'receipt' must be an object")
    signature = receipt.get("signature")
    if not isinstance(signature, str) or len(signature) < 16:
        raise ValueError("PREDICTED.json receipt.signature is missing or too short")
    if not receipt.get("agent_id"):
        raise ValueError("PREDICTED.json receipt.agent_id is missing")


def _check_bind(data: dict) -> str:
    handle = data.get("handle")
    if not isinstance(handle, str) or not handle.strip():
        raise ValueError("PREDICTED.json 'handle' must be a non-empty string")
    _check_order(data.get("order"))
    _check_receipt(data.get("receipt"))
    return handle.strip()


def _atomic_copy(source: Path, destination: Path) -> None:
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        dir=destination.parent, prefix=".predicted-", suffix=".tmp",
        delete=False,
    ) as tmp:
        tmp.write(source.read_bytes())
        tmp_path = Path(tmp.name)
    tmp_path.replace(destination)


def main() -> int:
    bot_dir = Path(__file__).resolve().parent
    # The grader mounts /output; OUTPUT_DIR only exists so the copy can
    # be exercised locally without root (default stays /output).
    output_dir = Path(os.environ.get("OUTPUT_DIR", "/output"))
    try:
        data = _load_bind(bot_dir)
        handle = _check_bind(data)
    except (OSError, ValueError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        return _fail(str(exc))
    source = bot_dir / "PREDICTED.json"
    destination = output_dir / "PREDICTED.json"
    try:
        _atomic_copy(source, destination)
    except OSError as exc:
        return _fail(f"could not write {destination}: {exc}")
    # Re-read what we wrote and confirm it parses and matches the handle,
    # so a truncated write can never pass silently.
    try:
        written = json.loads(destination.read_text(encoding="utf-8"))
        if written.get("handle") != handle:
            return _fail("written PREDICTED.json handle does not match the source")
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        return _fail(f"written PREDICTED.json failed re-validation: {exc}")
    print(f"main.py: bind OK for agent '{handle}'; copied PREDICTED.json to {destination}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
