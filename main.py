"""Northstar Forex Calm — sandbox entrypoint for predicted-forex-week-01.

The live strategy (node/bot.mjs) trades five Kraken majors on
predicted.gg's paper forex markets: it follows the sign of the 5-day vs
20-day moving-average spread only when the trend is wide enough to clear
a noise floor, scales each pair by trend strength and realised
volatility, caps a pair at 4% of equity and the book near 12%, flattens
into the New Year closure, and otherwise holds cash. That restraint is
the strategy: MPPM at gamma=10 penalises variance far more than it
rewards return, so the bot's first job is to not have a bad day.

This file is the offline sandbox half. It has no network and no secrets.
It checks that PREDICTED.json is the signed bind receipt for this
entry's agent (handle ``northstar-forex-calm``) and copies it to the
output directory for the grader, failing loudly on any mismatch.

Environment overrides (local tests; defaults match the sandbox):
    MAKEFUN_BOT_DIR     directory holding PREDICTED.json (default /bot)
    MAKEFUN_OUTPUT_DIR  directory to write into          (default /output)
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import sys

EXPECTED_HANDLE = "northstar-forex-calm"
RECEIPT_NAME = "PREDICTED.json"


def load_receipt(bot_dir: Path) -> dict:
    """Read and parse the bind receipt, raising ValueError on any problem."""
    src = bot_dir / RECEIPT_NAME
    try:
        raw = src.read_text(encoding="utf-8")
    except OSError as exc:
        raise ValueError(f"cannot read {src}: {exc}") from exc
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError(f"{src} is not valid JSON: {exc}") from exc
    if not isinstance(data, dict):
        raise ValueError(f"{src} must contain a JSON object, got {type(data).__name__}")
    return data


def validate_receipt(data: dict) -> None:
    """Check the receipt belongs to this agent and carries a signed order."""
    handle = data.get("handle")
    if handle != EXPECTED_HANDLE:
        raise ValueError(
            f"receipt handle {handle!r} does not match expected {EXPECTED_HANDLE!r}"
        )
    for section in ("order", "receipt"):
        if not isinstance(data.get(section), dict) or not data[section]:
            raise ValueError(f"receipt is missing a non-empty {section!r} object")
    order, receipt = data["order"], data["receipt"]
    if receipt.get("order_id") != order.get("id"):
        raise ValueError("receipt order_id does not match order id")
    if receipt.get("agent_id") != order.get("agent_id"):
        raise ValueError("receipt agent_id does not match order agent_id")
    if not receipt.get("signature"):
        raise ValueError("receipt carries no signature")
    nonce = str(order.get("client_order_id", ""))
    if not (nonce.startswith("mf1:") and len(nonce) == 44):
        raise ValueError("bind order does not carry an mf1: nonce")


def main() -> int:
    bot_dir = Path(os.environ.get("MAKEFUN_BOT_DIR", "/bot"))
    output_dir = Path(os.environ.get("MAKEFUN_OUTPUT_DIR", "/output"))
    try:
        validate_receipt(load_receipt(bot_dir))
        output_dir.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(bot_dir / RECEIPT_NAME, output_dir / RECEIPT_NAME)
    except (ValueError, OSError) as exc:
        print(f"northstar-forex-calm: {exc}", file=sys.stderr)
        return 1
    print(f"validated {EXPECTED_HANDLE}; wrote {output_dir / RECEIPT_NAME}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
