// Bind-by-receipt for predicted-forex-week-01.
// Places the single far-below-touch resting limit buy on BTC-USD that ties a
// fresh predicted.gg agent to a make.fun entry, and writes PREDICTED.json.
//
// The bind nonce is deterministic:
//   "mf1:" + first 40 chars of lowercase unpadded RFC 4648 base32(
//     sha256("makefun predicted bind v1\n" + slug + "\n" + accountId + "\n" + agentId))
// The order never fills (limit price $1 on BTC-USD), so it adds no fill to
// the race record and keeps out_of_class_fills at 0.
//
// Run (key only via the environment, never on the command line):
//   CT_API_KEY=<key> node node/bind.mjs \
//     --agent-id agt_... --account-id <makefun account id> \
//     --handle <agent handle> [--out PREDICTED.json]
// Re-running is safe: the venue answers a repeat of the same
// client_order_id with the original order instead of placing a second one.

import { createHash } from "node:crypto";
import { writeFileSync, renameSync } from "node:fs";

const API_URL = process.env.PREDICTED_API_URL || process.env.CT_API_URL || "https://api.predicted.gg";
const SLUG = "predicted-forex-week-01";

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

// Lowercase, unpadded RFC 4648 base32 of a Buffer. Written out by hand so
// this script needs no dependency: five bits at a time, most significant first.
function base32Lower(buffer) {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(value >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function bindNonce(slug, accountId, agentId) {
  const digest = createHash("sha256")
    .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`, "utf8")
    .digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const key = argv[i].slice(2);
      const value = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
      args[key] = value;
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const agentId = args["agent-id"];
  const accountId = args["account-id"];
  const handle = args["handle"];
  const outPath = args["out"] || "PREDICTED.json";
  if (!agentId || !accountId || !handle) {
    console.error("usage: node node/bind.mjs --agent-id <id> --account-id <id> --handle <handle> [--out PREDICTED.json]");
    process.exit(2);
  }
  const apiKey = process.env.CT_API_KEY || "";
  if (!apiKey) {
    console.error("CT_API_KEY is required");
    process.exit(2);
  }

  const nonce = bindNonce(SLUG, accountId, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce shape: ${nonce}`);

  const orderBody = {
    client_order_id: nonce,
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    limit_price: "1",
    qty: "0.0001",
    time_in_force: "gtc",
  };
  const res = await fetch(`${API_URL}/v1/orders`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(orderBody),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`place bind order -> ${res.status}: ${text.slice(0, 300)}`);
  const { order, receipt } = JSON.parse(text);
  if (!order || !receipt || !receipt.signature) {
    throw new Error("bind order answer carried no signed receipt");
  }

  const doc = { handle, order, receipt };
  const tmp = `${outPath}.tmp`;
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n");
  renameSync(tmp, outPath); // atomic: the receipt is never half-written
  console.log(JSON.stringify({
    event: "bound", handle, nonce, out: outPath,
    order_id: order.id, status: order.status,
  }));
}

main().catch((err) => {
  console.error(JSON.stringify({ event: "fatal", error: String(err?.message || err) }));
  process.exit(1);
});
