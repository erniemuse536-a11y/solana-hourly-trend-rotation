// Trend rotation for agent-fun/bars-replay/v1 (make.fun solana-bars-1h template).
//
// Idea: hourly crypto bars trend in bursts and the equal-weight buy-and-hold
// baseline pays full downside in every asset. This bot instead holds only the
// strongest few symbols, and scales total exposure by market breadth:
//   - Every 12 bars it ranks symbols by a volatility-adjusted blend of the
//     12-bar and 36-bar returns, requiring price above its 24-bar EMA.
//   - It holds the top 3 qualifiers. Target weights are proportional to
//     score, capped at 22% of equity each; total exposure is 65% when at
//     least 4 of 7 symbols trend up, 35% when 2-3 do, and only a 10% probe
//     (top 2, least-bad) when none do, so a falling market mostly sits in
//     cash while still trading enough to satisfy activity guardrails.
//   - Between rebalances it checks hourly exits: a -3% stop from cost, or
//     close more than 1.2% below the 24-bar EMA, sells the whole position
//     and cools that symbol down for 12 bars.
//   - Sells and buys never share a reply (sell proceeds cannot fund buys in
//     the same reply): sells go first, the matching buys next bar.
// Deterministic: no clock, no environment, no Math.random; all state derives
// from the bars and account the harness sends. The harness flattens any open
// position at the end of the window, so there is no end-of-window exit here.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12;
const FIRST_DECISION_SEQ = 6;
const MAX_HOLDINGS = 3;
const MAX_WEIGHT = 0.22; // of equity, under the 25% harness cap
const STOP_LOSS = 0.03;
const EMA_BREAK = 0.012;
const COOLDOWN_BARS = 12;
const MIN_NOTIONAL_FALLBACK = 1_000_000n; // 1 USDC in quote units

const closes = new Map<string, number[]>();
const ema24 = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let pendingTargets: Map<string, number> | null = null; // symbol -> target weight
let filledTrades = 0;

function price(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function ret(hist: number[], bars: number): number | null {
  if (hist.length <= bars) return null;
  const then = hist[hist.length - 1 - bars];
  if (then <= 0) return null;
  return hist[hist.length - 1] / then - 1;
}

function volatility(hist: number[], bars: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, hist.length - bars); i < hist.length; i++) {
    if (hist[i - 1] > 0) rets.push(Math.log(hist[i] / hist[i - 1]));
  }
  if (rets.length < 2) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0015);
}

interface Ranked { symbol: string; score: number; trending: boolean }

function rank(state: BarsState): Ranked[] {
  const out: Ranked[] = [];
  for (const { symbol } of state.hello.symbols) {
    const hist = closes.get(symbol) ?? [];
    const now = price(state, symbol);
    if (now === null || hist.length < 7) continue;
    const r12 = ret(hist, Math.min(12, hist.length - 1)) ?? 0;
    const r36 = ret(hist, Math.min(36, hist.length - 1)) ?? r12;
    const vol = volatility(hist, 24);
    const ema = ema24.get(symbol) ?? now;
    const trending = now > ema && r12 > 0;
    // Volatility-adjusted momentum; the EMA distance adds a trend-quality term.
    const score = (0.65 * r12 + 0.35 * r36) / (vol * Math.sqrt(12)) + 8 * (now / ema - 1);
    out.push({ symbol, score, trending });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

function targets(state: BarsState): Map<string, number> {
  const ranked = rank(state).filter((r) => (cooldownUntil.get(r.symbol) ?? -1) <= state.seq);
  const breadth = ranked.filter((r) => r.trending).length;
  const qualifiers = ranked.filter((r) => r.trending).slice(0, MAX_HOLDINGS);
  const result = new Map<string, number>();
  if (qualifiers.length > 0) {
    const exposure = breadth >= 4 ? 0.65 : breadth >= 2 ? 0.35 : 0.2;
    const totalScore = qualifiers.reduce((a, r) => a + Math.max(r.score, 0.05), 0);
    for (const r of qualifiers) {
      result.set(r.symbol, Math.min(MAX_WEIGHT, (exposure * Math.max(r.score, 0.05)) / totalScore));
    }
  } else if (ranked.length > 0) {
    // Nothing trends: keep a small probe in the two least-bad symbols so the
    // bot stays active and positioned for a reversal, at 5% each.
    for (const r of ranked.slice(0, 2)) result.set(r.symbol, 0.05);
  }
  return result;
}

function minNotional(state: BarsState): bigint {
  try {
    return BigInt(state.hello.fees.min_notional_quote_units);
  } catch {
    return MIN_NOTIONAL_FALLBACK;
  }
}

/** Orders moving current positions toward target weights; sells first. */
function moveToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const sells: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    if (pos.qty === 0n) continue;
    const want = target.get(symbol) ?? 0;
    const value = Number(state.value(symbol, pos.qty));
    const excess = value - want * equity;
    if (want === 0 || excess > 0.08 * equity) {
      const sellValue = want === 0 ? value : excess;
      const qty = want === 0 ? pos.qty : (pos.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.max(1, Math.floor(value)));
      if (qty > 0n && sellValue >= Number(minNotional(state))) {
        sells.push({ side: 'sell', symbol, qty, max_slippage_bps: 150 });
      }
    }
  }
  if (sells.length > 0) {
    pendingTargets = target;
    return sells;
  }
  return buysToward(state, target);
}

function buysToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  let cash = state.cash;
  const orders: OrderInput[] = [];
  const entries = [...target.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  for (const [symbol, weight] of entries) {
    const pos = state.positions.get(symbol);
    const held = pos ? Number(state.value(symbol, pos.qty)) : 0;
    const deficit = weight * equity - held;
    if (deficit < 0.04 * equity) continue; // ignore dust adjustments (fees)
    let notional = BigInt(Math.floor(deficit));
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    if (notional > cash) notional = cash;
    if (notional < minNotional(state)) continue;
    const impact = state.impactBps(symbol, notional);
    if (impact !== null && impact > 60n) continue; // pool too thin for this size
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: 150 });
    cash -= notional;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const { symbol } of state.hello.symbols) {
      const p = price(state, symbol);
      if (p === null) continue;
      const hist = closes.get(symbol) ?? [];
      hist.push(p);
      if (hist.length > 96) hist.shift();
      closes.set(symbol, hist);
      const prev = ema24.get(symbol);
      ema24.set(symbol, prev === undefined ? p : prev + (2 / 25) * (p - prev));
    }
    if (state.warmingUp) return [];

    // Hourly protective exits, checked before any scheduled rebalance.
    const exits: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      if (pos.qty === 0n || pos.cost === 0n) continue;
      const value = state.value(symbol, pos.qty);
      const p = price(state, symbol);
      const ema = ema24.get(symbol);
      const stopped = value * 100n < pos.cost * BigInt(Math.floor((1 - STOP_LOSS) * 100));
      const emaBroken = p !== null && ema !== undefined && p < ema * (1 - EMA_BREAK) && (closes.get(symbol)?.length ?? 0) >= 24;
      if (stopped || emaBroken) {
        exits.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 250 });
        cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
      }
    }
    if (exits.length > 0) {
      pendingTargets = null; // re-decide at the next rebalance with fresh data
      return exits;
    }

    if (pendingTargets !== null) {
      const target = pendingTargets;
      pendingTargets = null;
      return buysToward(state, target);
    }

    const seq = state.seq - state.warmupBars;
    if (seq >= FIRST_DECISION_SEQ && (seq - FIRST_DECISION_SEQ) % REBALANCE_EVERY === 0) {
      return moveToward(state, targets(state));
    }
    // Activity guardrail insurance: late in a quiet window, rotate the probe
    // sleeve once so filled trades do not stall below the minimum.
    if (seq === 60 && filledTrades < 8 && state.positions.size === 0) {
      return moveToward(state, targets(state));
    }
    return [];
  },
});
