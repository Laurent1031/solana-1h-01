// Solana 1H paper-trading bot (agent-fun/bars-replay/v1, long only).
//
// Design: a small equal-weight core plus a mean-reversion sleeve.
//   - Core: 2% of equity in every symbol from the first tradable batch, so a
//     rally that starts immediately is still participated in. A symbol sold
//     out by the hard stop is re-bought back to core size after a cooldown.
//   - Dip sleeve: when a symbol is oversold on hourly bars (close at least
//     1.5 standard deviations under its 20-bar mean AND Wilder RSI(14) at or
//     under 35) and the latest close ticks up versus the bar before, the
//     position is raised toward a volatility-scaled target near 22% of
//     equity (never past the 25% per-symbol weight cap). Buying weakness
//     with a first up-tick as confirmation, instead of chasing strength,
//     is the edge this bot is built on: hourly crypto moves overextend and
//     partly revert far more often than they trend cleanly for days.
//   - Trim: when a position is overbought (z-score at or over +1.2, or RSI
//     at or over 65) and worth materially more than core size, it is sold
//     back down to core size, banking the reversion.
//   - Hard stop: a position worth 12% under its cost is sold entirely and
//     left alone for 12 bars, so a genuine crash cannot drag the book past
//     the drawdown guardrail; the core re-buy then re-establishes exposure
//     at the lower level.
//   - Guardrail filler: a small buy late in the window if filled trades are
//     somehow still under the minimum, so the trade-count guardrail holds
//     even in a perfectly flat market.
//
// Parameters are round, standard values (20-bar z-score, RSI 14, 35/65
// bands); nothing is fitted to the dev window. Decisions use closes only
// and fill at the next bar's open with slippage capped at 1.5%.

import { BPS, runBars, type Bar, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const CORE_WEIGHT = 0.02;
const DIP_TARGET = 0.22;
const Z_BARS = 20;
const Z_ENTRY = -1.5;
const Z_EXIT = 1.2;
const RSI_BARS = 14;
const RSI_ENTRY = 35;
const RSI_EXIT = 65;
const STOP_LOSS = 0.88; // sell all at -12% versus cost (fees included in cost)
const COOLDOWN_BARS = 12;
const REBUY_EVERY_BARS = 6;
const TRIM_ABOVE_CORE = 1.3; // only trim when worth 30%+ over core size
const MIN_TRADE = 50_000_000n; // 50 USDC in micro-units; smaller adjustments are fee fodder
const MAX_SLIPPAGE_BPS = 150;
const GUARDRAIL_TRADES = 10; // stay comfortably above the 8-trade minimum
const GUARDRAIL_FROM_BAR = 40;
const GUARDRAIL_NOTIONAL = 60_000_000n; // 60 USDC

interface Series {
  closes: number[];
  avgGain: number | null;
  avgLoss: number | null;
  seedGain: number;
  seedLoss: number;
  seedCount: number;
  prevClose: number | null;
  stoppedAt: number; // seq of the last hard-stop exit, -1 if none
}

const series = new Map<string, Series>();
let started = false;
let filledTrades = 0;

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], avgGain: null, avgLoss: null, seedGain: 0, seedLoss: 0, seedCount: 0, prevClose: null, stoppedAt: -1 };
    series.set(symbol, s);
  }
  return s;
}

function pushBar(bar: Bar, priceScale: number): void {
  const s = getSeries(bar.symbol);
  const close = Number(bar.c) / 10 ** priceScale;
  s.closes.push(close);
  if (s.closes.length > 96) s.closes.shift();
  if (s.prevClose !== null) {
    const change = close - s.prevClose;
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    if (s.avgGain === null || s.avgLoss === null) {
      s.seedGain += gain;
      s.seedLoss += loss;
      s.seedCount++;
      if (s.seedCount >= RSI_BARS) {
        s.avgGain = s.seedGain / RSI_BARS;
        s.avgLoss = s.seedLoss / RSI_BARS;
      }
    } else {
      s.avgGain = (s.avgGain * (RSI_BARS - 1) + gain) / RSI_BARS;
      s.avgLoss = (s.avgLoss * (RSI_BARS - 1) + loss) / RSI_BARS;
    }
  }
  s.prevClose = close;
}

function rsi(s: Series): number | null {
  if (s.avgGain === null || s.avgLoss === null) return null;
  const total = s.avgGain + s.avgLoss;
  return total === 0 ? 50 : (100 * s.avgGain) / total;
}

function zScore(s: Series): number | null {
  if (s.closes.length < Z_BARS) return null;
  const window = s.closes.slice(-Z_BARS);
  const mean = window.reduce((a, x) => a + x, 0) / Z_BARS;
  const variance = window.reduce((a, x) => a + (x - mean) * (x - mean), 0) / Z_BARS;
  const sd = Math.sqrt(variance);
  return sd > 0 ? (window[Z_BARS - 1] - mean) / sd : 0;
}

/** Hourly realised volatility over the last day of closes (fraction). */
function volatility(s: Series): number {
  const closes = s.closes.slice(-25);
  if (closes.length < 8) return 0.008;
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 6) return 0.008;
  const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
  const variance = rets.reduce((a, x) => a + (x - mean) * (x - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (info !== undefined) pushBar(bar, info.price_scale);
    }
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const equity = state.equity;
    const coreValue = BigInt(Math.floor(Number(equity) * CORE_WEIGHT));
    const orders: OrderInput[] = [];
    let cash = state.cash;

    const buy = (symbol: string, notional: bigint): boolean => {
      if (orders.length >= caps.max_orders_per_bar) return false;
      const room = state.weightRoom(symbol);
      let amount = notional < room ? notional : room;
      if (amount > cash) amount = cash;
      if (amount < minNotional || amount < MIN_TRADE) return false;
      const order: BuyInput = { side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS };
      orders.push(order);
      cash -= amount;
      return true;
    };
    const sellQty = (symbol: string, qty: bigint): boolean => {
      if (orders.length >= caps.max_orders_per_bar || qty <= 0n) return false;
      const order: SellInput = { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      orders.push(order);
      return true;
    };

    // Opening core book.
    if (!started) {
      const priced = state.hello.symbols.map((s) => s.symbol).filter((symbol) => state.close(symbol) !== null);
      if (priced.length === 0) return [];
      started = true;
      for (const symbol of priced.slice(0, caps.max_open_positions)) buy(symbol, coreValue);
      return orders;
    }

    const weightCap = caps.max_weight_bps / Number(BPS) - 0.005;

    for (const { symbol } of state.hello.symbols) {
      const s = getSeries(symbol);
      const held = state.positions.get(symbol);
      const value = state.value(symbol, held?.qty ?? 0n);
      const z = zScore(s);
      const r = rsi(s);
      const cooling = s.stoppedAt >= 0 && batch.seq - s.stoppedAt < COOLDOWN_BARS;

      // Hard stop first: a broken position leaves entirely.
      if (held !== undefined && held.cost > 0n && value * 100n <= held.cost * BigInt(Math.round(STOP_LOSS * 100))) {
        if (sellQty(symbol, held.qty)) s.stoppedAt = batch.seq;
        continue;
      }

      // Oversold with an up-tick: raise toward the dip target.
      const closes = s.closes;
      const tickedUp = closes.length >= 2 && closes[closes.length - 1] >= closes[closes.length - 2];
      if (!cooling && z !== null && r !== null && z <= Z_ENTRY && r <= RSI_ENTRY && tickedUp) {
        const volFactor = Math.min(1.15, Math.max(0.7, 0.007 / volatility(s)));
        const targetWeight = Math.min(DIP_TARGET * volFactor, weightCap);
        const target = BigInt(Math.floor(Number(equity) * targetWeight));
        if (target > value) buy(symbol, target - value);
        continue;
      }

      // Overbought and extended past core: trim back to core size.
      if (held !== undefined && ((z !== null && z >= Z_EXIT) || (r !== null && r >= RSI_EXIT))) {
        if (value > (coreValue * BigInt(Math.round(TRIM_ABOVE_CORE * 100))) / 100n) {
          const keepQty = (held.qty * coreValue) / value;
          sellQty(symbol, held.qty - keepQty);
        }
        continue;
      }

      // Flat and out of cooldown: re-establish the core position.
      if (held === undefined && !cooling && batch.seq % REBUY_EVERY_BARS === 0) {
        buy(symbol, coreValue);
      }
    }

    // Guardrail filler: never finish under the minimum trade count.
    if (orders.length === 0 && batch.seq >= GUARDRAIL_FROM_BAR && filledTrades < GUARDRAIL_TRADES) {
      const candidate = state.hello.symbols.map((s) => s.symbol).find((symbol) => state.close(symbol) !== null);
      if (candidate !== undefined) buy(candidate, GUARDRAIL_NOTIONAL);
    }

    return orders;
  },
});
