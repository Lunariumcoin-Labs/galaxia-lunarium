// Markets an exchange has closed (delisted or halted for good) leave the coin pages by themselves.
//
// Owner's rule (2026-12-11): "when an exchange delists the coin, the exchange's card on the coin has to go"
// (WEEX closed PIVX/USDT -- status HALT, the ticker answers "symbol invalid" -- and the card stayed).
//
// No extra requests: the public API snapshot (public-api.js) already reads every market's ticker each round
// and hands the results here. A failing market only counts while its exchange is up, i.e. while another
// market of the same exchange answers in the same round -- an exchange that is down as a whole (CoinEx
// answering 503 to every pair) is an outage, not a delisting, and hides nothing. An exchange with a single
// market here therefore never loses it automatically.
//   - the exchange rejects the market (HTTP 400/404/410/422: unknown / invalid symbol) for 1 hour -> hidden
//   - rate limits and refusals of access (HTTP 401/403/429) say nothing about the market: not counted
//   - any other failure (no answer, halted, empty) for 24 hours                       -> hidden
// A hidden market keeps being read; when its ticker answers again it comes back on its own.
// The owner gets an e-mail when a market is hidden and when it comes back.
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, 'data', 'market-delist.json');
const HARD_MS = 60 * 60 * 1000;
const SOFT_MS = 24 * 60 * 60 * 1000;

let state = null; // key "coin|exchange|pair" -> { coin, exchange, pair, since, hard, error, delistedAt }
function load() {
  if (state) return state;
  try { state = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch (e) { state = {}; }
  return state;
}
function save() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, FILE);
  } catch (e) { console.error('market-delist save failed', e && e.message); }
}
const keyOf = (coin, exchange, pair) => coin + '|' + exchange + '|' + pair;

function notify(subject, text) {
  try {
    const mailer = require('./mailer');
    const to = mailer.adminRecipients();
    if (to.length) mailer.send({ to, subject, text }).catch(() => {});
  } catch (e) { /* no mailer: the change is still logged */ }
  console.log('market-delist:', subject);
}

// rows: [{ coin, exchange, exchangeId, pair, type, cross, whenListed, t }] -- one round of tickers
function evaluate(rows, now = Date.now()) {
  load();
  let changed = false;
  const working = {}; // exchangeId -> number of markets that answered this round
  rows.forEach((r) => { if (r.t && r.t.ok && !r.t.halted) working[r.exchangeId] = (working[r.exchangeId] || 0) + 1; });
  rows.forEach((r) => {
    // DEX pools are not listed by anyone; a market not opened yet has its own rule (when_listed)
    if (r.type === 'DEX' || r.whenListed) return;
    const k = keyOf(r.coin, r.exchange, r.pair);
    const s = state[k];
    const ok = r.t && r.t.ok && !r.t.halted;
    if (ok) {
      if (s) {
        if (s.delistedAt) notify(`GaláxiaLunarium: ${r.exchange} ${r.pair} voltou`, `O mercado ${r.pair} da ${r.exchange} voltou a responder e reapareceu na página da moeda (${r.coin}).\nEstava fora desde ${new Date(s.delistedAt).toISOString()}.`);
        delete state[k];
        changed = true;
      }
      return;
    }
    // the exchange itself is not answering (no other market of it worked): an outage, nothing is counted
    if (!working[r.exchangeId]) return;
    const err = String((r.t && r.t.error) || (r.t && r.t.halted ? 'halted' : 'no price'));
    // too many requests / no access: the exchange is limiting us, not closing the market -- the count restarts
    if (/status (401|403|429)\b/.test(err)) { if (s && !s.delistedAt) { delete state[k]; changed = true; } return; }
    const hard = /status (400|404|410|422)\b/.test(err);
    if (!s) { state[k] = { coin: r.coin, exchange: r.exchange, pair: r.pair, since: now, hard, error: err.slice(0, 120), delistedAt: null }; changed = true; return; }
    if (s.hard !== hard || s.error !== err.slice(0, 120)) { s.hard = hard; s.error = err.slice(0, 120); changed = true; }
    if (!s.delistedAt && now - s.since >= (hard ? HARD_MS : SOFT_MS)) {
      s.delistedAt = now;
      changed = true;
      notify(`GaláxiaLunarium: ${r.exchange} ${r.pair} saiu da página`, `A ${r.exchange} parou o mercado ${r.pair} (${r.coin}): ${s.error}, desde ${new Date(s.since).toISOString()}, enquanto os outros mercados da ${r.exchange} respondem normalmente.\nO cartão da ${r.exchange} saiu da página da moeda. Se o mercado voltar a responder, ele reaparece sozinho.`);
    }
  });
  // markets that left the coin list (removed from the site) are forgotten
  const present = new Set(rows.map((r) => keyOf(r.coin, r.exchange, r.pair)));
  Object.keys(state).forEach((k) => { if (!present.has(k)) { delete state[k]; changed = true; } });
  if (changed) save();
}

function isDelisted(coin, exchange, pair) {
  const s = load()[keyOf(coin, exchange, pair)];
  return !!(s && s.delistedAt);
}
function listFor(coin) {
  return Object.values(load()).filter((s) => s.coin === coin && s.delistedAt)
    .map((s) => ({ exchange: s.exchange, pair: s.pair, since: new Date(s.since).toISOString() }));
}

module.exports = { evaluate, isDelisted, listFor };
