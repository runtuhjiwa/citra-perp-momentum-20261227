// Bind-by-receipt helper: places the far-below-touch resting BTC-USD limit
// buy carrying the deterministic mf1:<base32> nonce and writes PREDICTED.json.
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
function base32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

const slug = process.env.COMPETITION_SLUG || 'predicted-perps-week-01';
const accountId = process.env.MAKEFUN_ACCOUNT_ID;
const agentId = process.env.PREDICTED_AGENT_ID;
const handle = process.env.PREDICTED_AGENT_HANDLE;
const apiKey = process.env.CT_API_KEY;
if (!accountId || !agentId || !handle || !apiKey) {
  throw new Error('CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE required');
}
const digest = createHash('sha256')
  .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`, 'utf8')
  .digest();
const nonce = `mf1:${base32(digest).slice(0, 40)}`;

const res = await fetch('https://api.predicted.gg/v1/orders', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
  body: JSON.stringify({
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  }),
});
const body = await res.json();
if (!res.ok || !body.order || !body.receipt) {
  throw new Error(`bind failed HTTP ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
}
writeFileSync(
  new URL('./PREDICTED.json', import.meta.url),
  JSON.stringify({ handle, order: body.order, receipt: body.receipt }, null, 2) + '\n',
);
console.log(`bound @${handle} nonce=${nonce} order=${body.receipt.order_id}`);
