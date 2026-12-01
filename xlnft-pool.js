// XLNFT's PancakeSwap V2 pool (XLNFT/USDT) read straight from BNB Chain (owner, 2026-12-01: users sold XLNFT
// and the page did not follow). GeckoTerminal reports the average price of the LAST TRADE as the pool's
// price and 0% change when the day had a single trade; in a pool this small (about US$ 470) that was 4%
// above the real price after one 10,000 XLNFT sale. Here:
//  - price = USDT reserve / XLNFT reserve (getReserves of the pool, newest block);
//  - 24h change = that price against the price before the first reserve change (Sync event) of the last 24 hours;
//    no event in 24 hours means the price has not moved;
//  - 24h volume = the USDT side of every Swap event of the last 24 hours.
// The events are followed forward and kept in data/xlnft-pool.json; change and volume stay null until the last
// 24 hours were read completely, and the caller then falls back to its other source for them.
const fs = require('fs');
const path = require('path');

const PAIR = '0x66a9638e23c6e48c35d8def0fb311a6dc8a77b69'; // PancakeSwap V2 XLNFT/USDT
const TOKEN = '0x5a6625b65a917c872ceec781b6c4419f6abc8a48';
const TOPIC_SYNC = '0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e062b03a9fffbbad1';
const TOPIC_SWAP = '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822';
const CALL_RPCS = ['https://bsc-rpc.publicnode.com', 'https://bsc-dataseed.bnbchain.org', 'https://bsc-dataseed1.defibit.io'];
const LOG_RPCS = ['https://bsc-rpc.publicnode.com', 'https://bsc.rpc.blxrbdn.com']; // recent blocks / older blocks
const FILE = path.join(__dirname, 'data', 'xlnft-pool.json');
const DAY_S = 86400;
const WINDOW = 5000; // blocks per eth_getLogs
const LAG = 5; // newest blocks left for the next pass (reorgs)
const POLL_MS = 30 * 1000;
const CACHE_MS = 10 * 1000;
const hex = (n) => '0x' + n.toString(16);
const words = (data) => (String(data).slice(2).match(/.{64}/g) || []).map((w) => BigInt('0x' + w));
const unit = (wei) => Number(wei / 1000000000n) / 1e9; // both tokens have 18 decimals

// quick: one try per node, 4 s each (a visitor is waiting); otherwise two rounds of 15 s (background scan)
async function rpc(urls, method, params, quick) {
  let last = null;
  for (let a = 0; a < urls.length * (quick ? 1 : 2); a++) {
    if (a && !quick) await new Promise((r) => setTimeout(r, 400 * a));
    try {
      const r = await fetch(urls[a % urls.length], { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(quick ? 4000 : 15000) });
      const j = await r.json();
      if (j && j.result != null) return j.result;
      last = new Error((j && j.error && j.error.message) || 'no result');
    } catch (e) { last = e; }
  }
  throw last;
}

// events: [{ b: block, i: log index, t: unix time, s: [xlnft, usdt] reserves after (Sync) } or { ..., u: usdt traded, d: [xlnft, usdt] change of the reserves } (Swap)]
let state = { scannedTo: 0, completeFrom: 0, events: [] };
try { state = Object.assign(state, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch (e) { /* first run */ }
function save() {
  try {
    const tmp = FILE + '.' + process.pid + '.tmp';
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, FILE);
  } catch (e) { /* the state still serves from memory */ }
}

let lastScanAt = 0; // last complete pass
let tokenIs0 = null;
const order = (a, b) => (tokenIs0 ? [a, b] : [b, a]); // -> [xlnft, usdt]
async function side(quick) {
  if (tokenIs0 === null) tokenIs0 = ('0x' + (await rpc(CALL_RPCS, 'eth_call', [{ to: PAIR, data: '0x0dfe1681' }, 'latest'], quick)).slice(26)).toLowerCase() === TOKEN;
}
const timeOf = async (n) => parseInt((await rpc(CALL_RPCS, 'eth_getBlockByNumber', [hex(n), false])).timestamp, 16);

let scanning = false;
async function scan() {
  if (scanning) return;
  scanning = true;
  try {
    await side();
    const tip = parseInt(await rpc(CALL_RPCS, 'eth_blockNumber', []), 16) - LAG;
    const tipTime = await timeOf(tip);
    // first run, or too long without reading: start 25 hours back (block pace measured on the last 2,000 blocks)
    let from = state.scannedTo + 1;
    const pace = (tipTime - await timeOf(tip - 2000)) / 2000;
    const dayStart = tip - Math.ceil((25 * 3600) / Math.max(0.05, pace));
    if (!state.scannedTo || from < dayStart) {
      from = dayStart;
      state.completeFrom = tipTime - Math.floor((tip - from) * pace);
      state.events = []; // whatever came before the gap says nothing about the price since
    }
    for (let s = from; s <= tip; s += WINDOW) {
      const to = Math.min(tip, s + WINDOW - 1);
      const urls = tip - s > 4000 ? LOG_RPCS.slice().reverse() : LOG_RPCS;
      const logs = await rpc(urls, 'eth_getLogs', [{ address: PAIR, topics: [[TOPIC_SYNC, TOPIC_SWAP]], fromBlock: hex(s), toBlock: hex(to) }]);
      const times = {};
      for (const l of logs) {
        const b = parseInt(l.blockNumber, 16);
        if (!times[b]) times[b] = await timeOf(b);
        const w = words(l.data);
        const ev = { b, i: parseInt(l.logIndex, 16), t: times[b] };
        if (l.topics[0] === TOPIC_SYNC) ev.s = order(w[0], w[1]).map(unit);
        else {
          const [xi, ui] = order(w[0], w[1]).map(unit), [xo, uo] = order(w[2], w[3]).map(unit);
          ev.u = ui + uo;
          ev.d = [xi - xo, ui - uo];
        }
        if (!state.events.some((e) => e.b === ev.b && e.i === ev.i)) state.events.push(ev);
      }
      state.scannedTo = to;
    }
    state.events.sort((a, b) => a.b - b.b || a.i - b.i);
    // two days of events, and always the last reserve change before them
    const old = tipTime - 2 * DAY_S;
    const keep = state.events.filter((e) => e.t >= old);
    const before = state.events.filter((e) => e.t < old && e.s).pop();
    state.events = before ? [before].concat(keep) : keep;
    lastScanAt = Date.now();
    save();
  } catch (e) {
    console.error('xlnft pool scan failed', e && e.message);
  } finally { scanning = false; }
}

// price before the reserve change `ev` (a Sync): undo the Swap that the pool logs right after it
function priceBefore(ev) {
  const swap = state.events.find((e) => e.u != null && e.b === ev.b && e.i === ev.i + 1);
  const r = swap ? [ev.s[0] - swap.d[0], ev.s[1] - swap.d[1]] : ev.s; // adding/removing liquidity keeps the price
  return r[0] > 0 ? r[1] / r[0] : null;
}

let cache = { at: 0, promise: null };
// { price, change, volume, liquidity } in USDT, or null when the pool cannot be read
function ticker() {
  if (cache.promise && Date.now() - cache.at < CACHE_MS) return cache.promise;
  const promise = (async () => {
    try {
      await side(true);
      const w = words(await rpc(CALL_RPCS, 'eth_call', [{ to: PAIR, data: '0x0902f1ac' }, 'latest'], true));
      const [x, u] = order(w[0], w[1]).map(unit);
      if (!(x > 0) || !(u > 0)) return null;
      const price = u / x;
      const now = Date.now() / 1000;
      let change = null, volume = null;
      // the whole last day was read, and the reading is recent
      if (state.completeFrom && state.completeFrom <= now - DAY_S && lastScanAt > Date.now() - 10 * 60 * 1000) {
        const day = state.events.filter((e) => e.t >= now - DAY_S);
        const firstSync = day.find((e) => e.s);
        const lastSync = state.events.filter((e) => e.s).pop();
        const ref = firstSync ? priceBefore(firstSync) : (lastSync ? lastSync.s[1] / lastSync.s[0] : price);
        if (ref > 0) change = Math.round((price / ref - 1) * 1e6) / 1e4;
        volume = day.reduce((t, e) => t + (e.u || 0), 0);
      }
      return { price, change, volume, liquidity: u * 2 };
    } catch (e) {
      console.error('xlnft pool read failed', e && e.message);
      return null;
    }
  })();
  cache = { at: Date.now(), promise };
  return promise;
}

let started = false;
function start() {
  if (started) return;
  started = true;
  setTimeout(scan, 3000).unref();
  setInterval(scan, POLL_MS).unref();
}

module.exports = { PAIR, TOKEN, ticker, start, scan, state: () => state };
