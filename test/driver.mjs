// Local bars-replay/v1 simulator: feeds hello + hourly batches to ../main.ts
// over stdin, fills orders at the next bar's open (10 bps fee, 5 bps slippage,
// latency 1 bar, like the harness), and prints the reply log hash + final PnL.
// Usage: node test/driver.mjs [--dev <kit-dataset-dir>]
// Runs the bot twice on identical input and asserts byte-identical replies.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const SCENARIO = 'trend';
const SYMBOLS = [
  ['FARTCOIN', 10, 6, 0.85], ['JITOSOL', 7, 9, 215], ['POPCAT', 11, 9, 0.42],
  ['RAY', 9, 6, 1.9], ['SOL', 7, 9, 185], ['WETH', 6, 8, 3400], ['WIF', 10, 6, 0.95],
];
const CAPITAL = 10_000_000_000n; // 10,000 USDC, 6 decimals

function syntheticBars() {
  let seed = SCENARIO === 'trend' ? 1234567 : 7654321;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const drift = { FARTCOIN: -0.004, JITOSOL: 0.001, POPCAT: -0.002, RAY: -0.005, SOL: 0.004, WETH: 0.002, WIF: 0.006 };
  const bars = new Map();
  for (const [symbol, ps, , base] of SYMBOLS) {
    let p = base; const list = [];
    for (let i = 0; i < 72; i++) {
      const wave = SCENARIO === 'range' ? Math.sin(i / 5 + base) * 0.012 : 0;
      const shock = SCENARIO === 'range' && i % 17 === 12 ? -0.035 : 0;
      const change = (SCENARIO === 'trend' ? drift[symbol] : wave * 0.3) + shock + (rnd() - 0.5) * 0.01;
      const o = p; p = Math.max(p * (1 + change), base * 0.2);
      const scale = 10 ** ps;
      list.push({ symbol, t: 1767225600000 + i * 3600000, o: String(Math.round(o * scale)), h: String(Math.round(Math.max(o, p) * 1.002 * scale)), l: String(Math.round(Math.min(o, p) * 0.998 * scale)), c: String(Math.round(p * scale)), v: null, o_depth: ['3000000000000'], c_depth: ['3000000000000'] });
    }
    bars.set(symbol, list);
  }
  return bars;
}

function devBars(dir) {
  const man = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const bars = new Map();
  for (const s of man.symbols) {
    const text = zlib.gunzipSync(fs.readFileSync(path.join(dir, s.file))).toString('utf8');
    bars.set(s.symbol, text.trim().split('\n').map((l) => { const b = JSON.parse(l); return { symbol: s.symbol, t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v ?? null, o_depth: b.o_depth, c_depth: b.c_depth }; }));
  }
  return bars;
}

const WARMUP = (() => { const i = process.argv.indexOf('--warmup'); return i >= 0 ? Number(process.argv[i + 1]) : 0; })();
async function runOnce(barsBySymbol) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const child = spawn('node', [path.join(here, '..', 'main.ts')], { stdio: ['pipe', 'pipe', 'inherit'] });
  const replies = [];
  let buffer = '';
  const waiters = [];
  child.stdout.on('data', (d) => {
    buffer += d;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx); buffer = buffer.slice(idx + 1);
      if (waiters.length) waiters.shift()(line); else replies.push(line);
    }
  });
  const nextReply = () => replies.length ? Promise.resolve(replies.shift()) : new Promise((r) => waiters.push(r));
  const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');

  send({ type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '42',
    symbols: SYMBOLS.map(([symbol, ps, qs]) => ({ symbol, mint: 'x', price_scale: ps, qty_scale: qs })),
    capital: { quote: 'USDC', quote_scale: 6, quote_units: CAPITAL.toString() },
    bar_interval: '1h', first_close_ms: 1767225600000,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
    fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' }, latency_bars: 1, ...(WARMUP ? { warmup_bars: WARMUP } : {}) });

  const meta = new Map(SYMBOLS.map(([s, ps, qs]) => [s, { ps, qs }]));
  let cash = CAPITAL;
  const positions = new Map(); // symbol -> {qty: bigint, cost: bigint}
  let pending = [];
  let filled = 0;
  const log = [];
  const n = Math.min(...[...barsBySymbol.values()].map((b) => b.length));
  const valueAt = (symbol, qty, priceRaw) => { const m = meta.get(symbol); return (qty * priceRaw * 1000000n) / 10n ** BigInt(m.qs + m.ps); };

  for (let seq = 0; seq < n; seq++) {
    const bars = SYMBOLS.map(([s]) => barsBySymbol.get(s)[seq]).filter(Boolean);
    const fills = [];
    for (const order of pending) {
      const bar = bars.find((b) => b.symbol === order.symbol);
      if (!bar) { fills.push({ client_id: order.client_id, symbol: order.symbol, side: order.side, status: 'rejected', reason: 'no_bar', decided_bar: seq - 1, fill_bar: seq, price: '0', qty: '0', notional_quote_units: '0', fee_quote_units: '0' }); continue; }
      const m = meta.get(order.symbol);
      if (order.side === 'buy') {
        const notional = BigInt(order.notional_quote_units);
        if (notional > cash) { fills.push({ client_id: order.client_id, symbol: order.symbol, side: 'buy', status: 'rejected', reason: 'insufficient_cash', decided_bar: seq - 1, fill_bar: seq, price: bar.o, qty: '0', notional_quote_units: '0', fee_quote_units: '0' }); continue; }
        const fee = notional / 1000n;
        const price = (BigInt(bar.o) * 10005n) / 10000n;
        const qty = ((notional - fee) * 10n ** BigInt(m.qs + m.ps)) / (price * 1000000n);
        cash -= notional;
        const pos = positions.get(order.symbol) ?? { qty: 0n, cost: 0n };
        pos.qty += qty; pos.cost += notional; positions.set(order.symbol, pos);
        filled++;
        fills.push({ client_id: order.client_id, symbol: order.symbol, side: 'buy', status: 'filled', reason: null, decided_bar: seq - 1, fill_bar: seq, price: price.toString(), qty: qty.toString(), notional_quote_units: notional.toString(), fee_quote_units: fee.toString() });
      } else {
        const pos = positions.get(order.symbol) ?? { qty: 0n, cost: 0n };
        const qty = BigInt(order.qty) > pos.qty ? pos.qty : BigInt(order.qty);
        const price = (BigInt(bar.o) * 9995n) / 10000n;
        const gross = valueAt(order.symbol, qty, price);
        const fee = gross / 1000n;
        cash += gross - fee;
        pos.cost = pos.qty > 0n ? (pos.cost * (pos.qty - qty)) / pos.qty : 0n;
        pos.qty -= qty;
        if (pos.qty === 0n) positions.delete(order.symbol); else positions.set(order.symbol, pos);
        filled++;
        fills.push({ client_id: order.client_id, symbol: order.symbol, side: 'sell', status: 'filled', reason: null, decided_bar: seq - 1, fill_bar: seq, price: price.toString(), qty: qty.toString(), notional_quote_units: gross.toString(), fee_quote_units: fee.toString() });
      }
    }
    pending = [];
    let equity = cash;
    const posList = [];
    for (const [symbol, pos] of positions) {
      const bar = bars.find((b) => b.symbol === symbol);
      if (bar) equity += valueAt(symbol, pos.qty, BigInt(bar.c));
      posList.push({ symbol, qty: pos.qty.toString(), cost_quote_units: pos.cost.toString() });
    }
    send({ type: 'batch', seq, t: bars[0].t, bars, fills, account: { cash_quote_units: cash.toString(), positions: posList, equity_quote_units: equity.toString() } });
    const replyLine = await nextReply();
    log.push(replyLine);
    pending = JSON.parse(replyLine).orders;
  }
  // Flatten at last close, like the harness.
  let finalEquity = cash;
  const lastBars = SYMBOLS.map(([s]) => barsBySymbol.get(s)[n - 1]);
  for (const [symbol, pos] of positions) {
    const bar = lastBars.find((b) => b.symbol === symbol);
    const gross = valueAt(symbol, pos.qty, BigInt(bar.c));
    finalEquity += gross - gross / 1000n;
  }
  send({ type: 'done', seq: n, reason: 'end_of_data', account: { cash_quote_units: finalEquity.toString(), positions: [], equity_quote_units: finalEquity.toString() } });
  child.stdin.end();
  await new Promise((r) => child.on('close', r));
  return { log: log.join('\n'), pnlUsdc: Number(finalEquity - CAPITAL) / 1e6, filled };
}

const devIdx = process.argv.indexOf('--dev');
let bars = devIdx >= 0 ? devBars(process.argv[devIdx + 1]) : syntheticBars();
const lastIdx = process.argv.indexOf('--last');
if (lastIdx >= 0) { const k = Number(process.argv[lastIdx + 1]); for (const [s, l] of bars) bars.set(s, l.slice(-k)); }
const a = await runOnce(bars);
const b = await runOnce(bars);
const hash = createHash('sha256').update(a.log).digest('hex');
console.log(JSON.stringify({ scenario: devIdx >= 0 ? 'dev-dataset' : SCENARIO, bars: Math.min(...[...bars.values()].map((x) => x.length)), replies: a.log.split('\n').length, filledTrades: a.filled, pnlUsdc: Math.round(a.pnlUsdc * 100) / 100, replyLogSha256: hash, deterministic: a.log === b.log }, null, 2));
if (a.log !== b.log) { console.error('NON-DETERMINISTIC'); process.exit(1); }
