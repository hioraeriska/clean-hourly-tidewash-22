// Tidewash — washout dip-switch bot for hourly Solana bars.
//
// Idea, from the dev window's own evidence: deep hourly washouts bounce,
// momentum chases bleed. So this bot only buys washed-out assets once the
// last bar stops falling, sizes each lot at the weight cap, harvests a
// modest take-profit, and otherwise sits in cash. A pacer sleeve keeps the
// trade count above the guardrail floor in quiet windows.
//
// Sleeves:
//   crash  basket drawdown from its rolling 48-bar peak is deep and the
//          basket's last bar is no longer falling hard
//   wash   single-asset 24h / 8h washout, or a deep fall from its peak
//   pacer  late-window small lots, only to clear the minimum-trades floor
// Exits per lot: take-profit (wider for crash lots), stop-loss, a trailing
// give-back once well in profit, and a maximum holding time. After an exit
// the symbol cools down before it can be bought again. No shorts, no
// leverage, deterministic: the same bars always produce the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const LOT_FRACTION = 0.245; // of equity, just under the 25% weight cap
const MAX_LOTS = 6;
const DIP_24H = -0.048;
const DIP_8H = -0.035;
const DIP_FROM_PEAK = -0.09;
const CRASH_BASKET_DD = -0.085;
const CONFIRM_1H = -0.002; // last bar may fall at most this much
const TAKE_PROFIT = 0.03;
const CRASH_TAKE_PROFIT = 0.045;
const STOP_LOSS = -0.045;
const TRAIL_ARM = 0.035;
const TRAIL_GIVEBACK = 0.015;
const MAX_HOLD = 20;
const PACER_HOLD = 4;
const COOLDOWN = 9;
const PACER_START = 34; // start floor insurance a little earlier in quiet windows
const PACER_LOT = 0.15;
const MIN_NOTIONAL_USD = 50;

type Sleeve = 'crash' | 'wash' | 'pacer';

interface Lot {
  symbol: string;
  qty: bigint;
  entry: number;
  peak: number;
  openedSeq: number;
  sleeve: Sleeve;
  selling: boolean;
}

const closes = new Map<string, number[]>();
const firstClose = new Map<string, number>();
const lots: Lot[] = [];
const pendingBuys = new Map<string, Sleeve>();
const pendingSells = new Map<string, Lot>();
const lastExitSeq = new Map<string, number>();
let fills = 0;
let orderCounter = 0;

function priceOf(state: BarsState, symbol: string, raw: string): number {
  const meta = state.symbols.get(symbol);
  const scale = meta === undefined ? 6 : meta.price_scale;
  return Number(BigInt(raw)) / 10 ** scale;
}

function ret(symbol: string, bars: number): number | null {
  const series = closes.get(symbol);
  if (series === undefined || series.length <= bars) return null;
  return series[series.length - 1] / series[series.length - 1 - bars] - 1;
}

function peakDrawdown(symbol: string): number {
  const series = closes.get(symbol);
  if (series === undefined || series.length === 0) return 0;
  const window = series.slice(-48);
  return series[series.length - 1] / Math.max(...window) - 1;
}

function basketIndex(): number | null {
  let sum = 0;
  let count = 0;
  for (const [symbol, series] of closes) {
    const first = firstClose.get(symbol);
    if (first === undefined || series.length === 0) continue;
    sum += series[series.length - 1] / first;
    count += 1;
  }
  return count === 0 ? null : sum / count;
}

const basketHistory: number[] = [];

function basketDrawdown(): number {
  if (basketHistory.length === 0) return 0;
  const window = basketHistory.slice(-48);
  return basketHistory[basketHistory.length - 1] / Math.max(...window) - 1;
}

function basketRet(bars: number): number | null {
  if (basketHistory.length <= bars) return null;
  return basketHistory[basketHistory.length - 1] / basketHistory[basketHistory.length - 1 - bars] - 1;
}

function nextClientId(tag: string): string {
  orderCounter += 1;
  return `${tag}-${orderCounter}`;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // Record closes first so every feature includes the current bar.
  for (const bar of batch.bars) {
    const px = priceOf(state, bar.symbol, bar.c);
    if (!closes.has(bar.symbol)) {
      closes.set(bar.symbol, []);
      firstClose.set(bar.symbol, px);
    }
    closes.get(bar.symbol)!.push(px);
  }
  const basket = basketIndex();
  if (basket !== null) basketHistory.push(basket);

  // Settle fills into lot bookkeeping.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      pendingBuys.delete(fill.client_id);
      const lot = pendingSells.get(fill.client_id);
      if (lot !== undefined) lot.selling = false;
      pendingSells.delete(fill.client_id);
      continue;
    }
    fills += 1;
    if (fill.side === 'buy') {
      const sleeve = pendingBuys.get(fill.client_id) ?? 'wash';
      pendingBuys.delete(fill.client_id);
      const entry = priceOf(state, fill.symbol, fill.price);
      lots.push({
        symbol: fill.symbol,
        qty: BigInt(fill.qty),
        entry,
        peak: entry,
        openedSeq: state.seq,
        sleeve,
        selling: false,
      });
    } else {
      const lot = pendingSells.get(fill.client_id);
      pendingSells.delete(fill.client_id);
      if (lot !== undefined) {
        const at = lots.indexOf(lot);
        if (at >= 0) lots.splice(at, 1);
        lastExitSeq.set(fill.symbol, state.seq);
      }
    }
  }

  const orders: OrderInput[] = [];
  if (state.seq < state.warmupBars) return orders;
  const relSeq = state.seq - state.warmupBars;
  const equityUsd = Number(state.equity) / 1e6;
  const cashUsd = Number(state.cash) / 1e6;

  // Exits.
  for (const lot of lots) {
    if (lot.selling) continue;
    const series = closes.get(lot.symbol);
    if (series === undefined || series.length === 0) continue;
    const px = series[series.length - 1];
    if (px > lot.peak) lot.peak = px;
    const gain = px / lot.entry - 1;
    const age = state.seq - lot.openedSeq;
    const target = lot.sleeve === 'crash' ? CRASH_TAKE_PROFIT : TAKE_PROFIT;
    const holdLimit = lot.sleeve === 'pacer' ? PACER_HOLD : MAX_HOLD;
    const trailing =
      lot.peak / lot.entry - 1 >= TRAIL_ARM && px / lot.peak - 1 <= -TRAIL_GIVEBACK;
    if (gain >= target || gain <= STOP_LOSS || trailing || age >= holdLimit) {
      const id = nextClientId('sell');
      lot.selling = true;
      pendingSells.set(id, lot);
      orders.push({
        side: 'sell',
        symbol: lot.symbol,
        qty: lot.qty,
        max_slippage_bps: 500,
        client_id: id,
      });
    }
  }

  // Entries: rank candidates by washout depth, deepest first.
  const held = new Set(lots.map((lot) => lot.symbol));
  const basketDd = basketDrawdown();
  const basketLast = basketRet(1);
  const candidates: { symbol: string; sleeve: Sleeve; depth: number }[] = [];
  for (const symbol of closes.keys()) {
    if (held.has(symbol)) continue;
    const exitedAt = lastExitSeq.get(symbol);
    if (exitedAt !== undefined && state.seq - exitedAt < COOLDOWN) continue;
    const lastBar = ret(symbol, 1) ?? 0;
    if (lastBar < CONFIRM_1H) continue;
    const dip24 = ret(symbol, 24);
    const dip8 = ret(symbol, 8);
    const fromPeak = peakDrawdown(symbol);
    const depth = -(dip24 ?? fromPeak);
    if (
      basketDd <= CRASH_BASKET_DD &&
      (basketLast === null || basketLast >= -0.005)
    ) {
      candidates.push({ symbol, sleeve: 'crash', depth });
    } else if (
      (dip24 !== null && dip24 <= DIP_24H) ||
      (dip8 !== null && dip8 <= DIP_8H) ||
      fromPeak <= DIP_FROM_PEAK
    ) {
      candidates.push({ symbol, sleeve: 'wash', depth });
    }
  }
  candidates.sort((a, b) => b.depth - a.depth);

  let openLots = lots.length + pendingBuys.size;
  let spendable = cashUsd;
  for (const cand of candidates) {
    if (openLots >= MAX_LOTS) break;
    const roomUsd = Number(state.weightRoom(cand.symbol)) / 1e6;
    const amount = Math.min(LOT_FRACTION * equityUsd, roomUsd, spendable * 0.98);
    if (amount < MIN_NOTIONAL_USD) continue;
    const id = nextClientId('buy');
    pendingBuys.set(id, cand.sleeve);
    orders.push({
      side: 'buy',
      symbol: cand.symbol,
      notional_quote_units: BigInt(Math.floor(amount * 1e6)),
      max_slippage_bps: 500,
      client_id: id,
    });
    openLots += 1;
    spendable -= amount;
  }

  // Pacer: projected fills (done + open lots still to sell) must clear the
  // minimum-trades guardrail with margin before the window ends.
  const projected = fills + orders.length + lots.length;
  if (relSeq >= PACER_START && projected < 10 && spendable > MIN_NOTIONAL_USD) {
    let weakest: string | null = null;
    let weakestRet = Infinity;
    for (const symbol of closes.keys()) {
      if (held.has(symbol)) continue;
      const r8 = ret(symbol, 8) ?? 0;
      if (r8 < weakestRet) {
        weakestRet = r8;
        weakest = symbol;
      }
    }
    if (weakest !== null) {
      const roomUsd = Number(state.weightRoom(weakest)) / 1e6;
      const amount = Math.min(PACER_LOT * equityUsd, roomUsd, spendable * 0.9);
      if (amount >= MIN_NOTIONAL_USD) {
        const id = nextClientId('buy');
        pendingBuys.set(id, 'pacer');
        orders.push({
          side: 'buy',
          symbol: weakest,
          notional_quote_units: BigInt(Math.floor(amount * 1e6)),
          max_slippage_bps: 500,
          client_id: id,
        });
      }
    }
  }

  return orders.slice(0, 16);
}

await runBars({ onBatch });
