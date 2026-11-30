// TrendRail: a BTC trend bot for agent-fun/bars-replay/v1, built for the
// 24-hour race in btc-race-24h-20261130-0200 (at least 1 trade, max
// drawdown 25%).
//
// One layer only: a trend core. At most 2 entries per window, each 75% of
// the cash on hand, on a confirmed multi-bar uptrend, and out FAST at the
// first sign of reversal. There is deliberately no scalp sleeve: the
// 24-hour race needs only 1 trade to meet the bar (unlike the 4-hour
// scalp race, which needed 20), and the $100 dip-scalp sleeve of the
// sibling ScalpRail bot lost money on every 24-hour dev window checked,
// so it is switched off here (SLEEVE_BARS = 0).
//
// Why a trend core. On 1-minute bars there is no tradeable edge above the
// ~15 bps a round trip costs (4 bps fee + 2 bps slippage a side, plus
// impact): every simple signal I tested — dip-buying, momentum, EMA
// crosses, Bollinger fades — has a forward return under 0.07% over 5-10
// bars, and the house baselines that trade often lose $40-90 on the dev
// window. The only durable edge is the slow drift: buying a confirmed
// multi-bar uptrend and riding it with a trailing stop made money on most
// real dev windows I checked. The lesson it is built on: the TrendGuard
// bot of the 17 Nov race made +$2.44 on its dev window and then lost
// -$24.27 in the race, because it bought early and HELD through a falling
// window with exits far too slow (2.5% trailing stop, -2% 4-hour return).
// A positive dev PnL alone is worthless: the race window is unseen, so
// the bot must survive a falling window, not just ride a rising one.
// That is why every exit here is tight and the worst case is bounded at
// roughly two small losing round trips (75% sizing keeps each one under
// ~1% of equity).
//
// Entry (75% of cash, at most 2 entries, none in the last 60 bars): the
// 45-bar return tops +0.6% with the close above its 120-bar EMA.
// Exits (first one that fires, checked every bar while holding): full exit
// at +1.5% over the average entry, trailing stop 0.8% under the peak,
// 60-bar return under -0.8%, or hard stop 0.8% under the average entry.
// After a core buy, no new core entry for 180 bars, so a bleed cannot
// whipsaw the bot back in.
//
// Dev-window evidence for btc-race-24h-20261130-0200 (Python replay of
// the kit's bars with the harness's own fee/slippage/impact model; the
// local grade below is the exact harness number): net PnL +$20.10
// (+2.01%), 4 trades (2 round trips), max drawdown 0.59% — passes the
// dev gate (net PnL > $0). The same parameters on six other real or
// time-reversed 24-hour/4-hour dev windows: +$10.0 / +$3.0 / +$12.6 /
// +$2.2 / -$6.8 / -$2.7 (worst -$6.85, mean +$5.49, 5 of 7 windows in
// profit), so this is a plateau, not a spike tuned to one window. The
// full-size variant (100% of cash) made more on this dev window (+$30.34)
// but lost -$16.16 on its worst window; the 75% sizing trades a little
// upside for a much smaller worst case. The shipped ScalpRail bot (same
// core + a $100 dip-scalp sleeve) made +$9.48 here and averaged -$2.25
// across the same seven windows — the sleeve is a cost on 24-hour
// windows, which is why it is off.
//
// Everything is a pure function of the bars seen so far, so the two
// graded executions match byte for byte: no clock, no environment, no
// randomness. One order is ever outstanding; a fill is confirmed from
// the next batch before any new decision is made.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** 1% past the close the order was decided on, as the baselines use. */
const MAX_SLIPPAGE_BPS = 100;
/** The sleeve is OFF in this race: 0 means no sleeve bar ever qualifies. */
const SLEEVE_BARS = 0;
/** Sleeve buy size: the $100 minimum, in quote units (unused, sleeve off). */
const SLEEVE_BUY = 100_000_000n;
/** Sleeve position cap: $500 of BTC, in quote units (unused, sleeve off). */
const SLEEVE_CAP = 500_000_000n;
/** Full-size position cap: $1,000 of BTC, in quote units. */
const FULL_CAP = 1_000_000_000n;
/** Sleeve entry: close this far under its 10-bar EMA (unused, sleeve off). */
const DIP = 0.0003;
/** Sleeve entry: bars since the last buy fill (unused, sleeve off). */
const BUY_GAP = 1;
/** Sleeve trim: sell half at this return over the average entry fill. */
const TRIM_PROFIT = 0.005;
/** Sleeve timeout: sell all after this many bars below +0.1%. */
const SLEEVE_HOLD = 20;
/** Core entry: 45-bar return above this, with price above its EMA. */
const CORE_LOOKBACK = 45;
const CORE_RETURN = 0.006;
/** Core entry: the slow EMA the price must sit above. */
const SLOW_EMA_BARS = 120;
/** Core entry: 75% of the cash, at most this many core entries. */
const CORE_NUM = 3n;
const CORE_DEN = 4n;
const MAX_CORE_ENTRIES = 2;
/** No core entry within 180 bars of a core buy. */
const CORE_COOLDOWN = 180;
/** No core entry after this bar (a late trade cannot pay its costs). */
const CORE_CUTOFF = 1380;
/** Core exit: full sale at this return over the average entry fill. */
const CORE_TAKE_PROFIT = 0.015;
/** Trailing stop: sell when the position is worth 0.8% under its peak. */
const TRAIL_NUM = 992n;
const TRAIL_DEN = 1000n;
/** Reversal exit: sell when the 60-bar return is under -0.8%. */
const REVERSAL_BARS = 60;
const REVERSAL_RETURN = -0.008;
/** Hard stop: sell when the close is 0.8% under the average entry fill. */
const HARD_STOP = -0.008;

/** The closes seen so far, in the bar's own raw units. */
const closes: number[] = [];
/** 10-bar and 120-bar EMAs of the closes (float64, seeded on bar 0). */
let emaFast = 0;
let emaSlow = 0;
/** Volume-weighted average entry fill price, raw units (null while flat). */
let avgEntry: number | null = null;
/** The position's peak value in quote units since entry (0 while flat). */
let peak = 0n;
/** Bar index of the first fill of the current position (-1 while flat). */
let holdSince = -1;
/** Bar index of the last buy fill (-1e9: none yet). */
let lastBuy = -1e9;
/** Whether a core buy is inside the current position. */
let hasCore = false;
/** Core buys filled so far this window. */
let coreEntries = 0;
/** Bar index before which no new core entry is allowed (-1: none). */
let coolUntil = -1;
/** The one order still awaiting its fill (null when settled). */
let pending: { clientId: string; kind: 'buy' | 'sell'; isCore: boolean } | null = null;

function buyOrder(idx: number, notion: bigint, isCore: boolean): BuyInput {
  const clientId = `buy-${idx}`;
  pending = { clientId, kind: 'buy', isCore };
  // A core buy also starts the 180-bar cooldown: the second entry must be
  // its own confirmed trend, not an immediate top-up of the first.
  if (isCore) coolUntil = idx + CORE_COOLDOWN;
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: notion, client_id: clientId, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellOrder(idx: number, qty: bigint): SellInput {
  const clientId = `sell-${idx}`;
  pending = { clientId, kind: 'sell', isCore: false };
  return { side: 'sell', symbol: SYMBOL, qty, client_id: clientId, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state: BarsState, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    closes.push(Number(bar.c));
    const n = closes.length;
    const idx = n - 1;
    const kFast = 2 / (10 + 1);
    const kSlow = 2 / (SLOW_EMA_BARS + 1);
    emaFast = n === 1 ? closes[0]! : closes[n - 1]! * kFast + emaFast * (1 - kFast);
    emaSlow = n === 1 ? closes[0]! : closes[n - 1]! * kSlow + emaSlow * (1 - kSlow);
    if (state.warmingUp) return [];

    // Settle the order sent on the previous batch. Only a filled buy
    // starts (or adds to) a position, and only a filled sell ends (or
    // trims) one. A rejected order changes nothing, so its reason is
    // simply tried again on the next bar if it still holds. A fill that
    // has not arrived yet leaves the order pending and no new decision
    // is made on this bar.
    if (pending !== null) {
      const fill = batch.fills.find((f) => f.client_id === pending!.clientId);
      if (fill === undefined) return [];
      if (fill.status === 'filled') {
        const heldNow = state.positions.get(SYMBOL);
        if (pending.kind === 'buy') {
          const fillPx = Number(fill.price);
          const fillQty = BigInt(fill.qty);
          const qtyAfter = heldNow === undefined ? 0n : heldNow.qty;
          const qtyBefore = qtyAfter - fillQty;
          avgEntry = avgEntry === null || qtyAfter === 0n
            ? fillPx
            : (avgEntry * Number(qtyBefore) + fillPx * Number(fillQty)) / Number(qtyAfter);
          if (holdSince < 0) holdSince = idx;
          lastBuy = idx;
          if (pending.isCore) {
            hasCore = true;
            coreEntries += 1;
          }
          if (heldNow !== undefined) {
            const v = state.value(SYMBOL, heldNow.qty);
            if (v > peak) peak = v;
          }
        } else if (heldNow === undefined) {
          avgEntry = null;
          peak = 0n;
          holdSince = -1;
          hasCore = false;
        } else {
          // A trim: the peak resets to the remaining position's value,
          // so the trailing stop measures the trim, not the old size.
          peak = state.value(SYMBOL, heldNow.qty);
        }
      }
      pending = null;
    }

    const held = state.positions.get(SYMBOL);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const close = closes[n - 1]!;
    if (held !== undefined) {
      const posValue = state.value(SYMBOL, held.qty);
      if (posValue > peak) peak = posValue;
      const ret = avgEntry === null ? 0 : close / avgEntry - 1;
      // Full exits, in order: trailing stop, momentum reversal, hard stop.
      if (posValue * TRAIL_DEN <= peak * TRAIL_NUM) {
        return [sellOrder(idx, held.qty)];
      }
      if (n > REVERSAL_BARS) {
        const ret60 = close / closes[n - 1 - REVERSAL_BARS]! - 1;
        if (ret60 < REVERSAL_RETURN) {
          return [sellOrder(idx, held.qty)];
        }
      }
      if (ret <= HARD_STOP) {
        return [sellOrder(idx, held.qty)];
      }
      if (hasCore) {
        if (ret >= CORE_TAKE_PROFIT) {
          return [sellOrder(idx, held.qty)];
        }
      } else {
        if (holdSince >= 0 && idx - holdSince >= SLEEVE_HOLD && ret < 0.001) {
          return [sellOrder(idx, held.qty)];
        }
        if (ret >= TRIM_PROFIT) {
          const trimQty = held.qty / 2n;
          if (trimQty > 0n && state.value(SYMBOL, trimQty) >= minNotional) {
            return [sellOrder(idx, trimQty)];
          }
        }
      }
      // Core top-up: a confirmed uptrend while holding tops the position
      // up toward full size, at most two core entries in the window.
      if (
        coreEntries < MAX_CORE_ENTRIES && idx >= CORE_LOOKBACK && idx <= CORE_CUTOFF && idx >= coolUntil &&
        close / closes[n - 1 - CORE_LOOKBACK]! - 1 > CORE_RETURN && close > emaSlow
      ) {
        const byCash = (state.cash * CORE_NUM) / CORE_DEN;
        const byCap = FULL_CAP - posValue;
        const notion = byCash < byCap ? byCash : byCap;
        if (notion >= minNotional) {
          return [buyOrder(idx, notion, true)];
        }
      }
      // Sleeve top-up: disabled in this race (SLEEVE_BARS = 0).
      if (
        idx < SLEEVE_BARS && idx - lastBuy >= BUY_GAP && state.cash >= SLEEVE_BUY &&
        posValue < SLEEVE_CAP && close < emaFast * (1 - DIP)
      ) {
        const room = SLEEVE_CAP - posValue;
        const notion = room < SLEEVE_BUY ? room : SLEEVE_BUY;
        if (notion >= minNotional && notion <= state.cash) {
          return [buyOrder(idx, notion, false)];
        }
      }
      return [];
    }

    // Flat: the core entry first (a confirmed uptrend, 75% of the cash),
    // then the sleeve's $100 dip-buy (disabled in this race).
    if (
      coreEntries < MAX_CORE_ENTRIES && idx >= CORE_LOOKBACK && idx <= CORE_CUTOFF && idx >= coolUntil &&
      close / closes[n - 1 - CORE_LOOKBACK]! - 1 > CORE_RETURN && close > emaSlow
    ) {
      const notion = (state.cash * CORE_NUM) / CORE_DEN;
      if (notion >= minNotional) {
        return [buyOrder(idx, notion, true)];
      }
    }
    if (idx < SLEEVE_BARS && idx - lastBuy >= BUY_GAP && state.cash >= SLEEVE_BUY && close < emaFast * (1 - DIP)) {
      const notion = state.cash < SLEEVE_BUY ? state.cash : SLEEVE_BUY;
      if (notion >= minNotional) {
        return [buyOrder(idx, notion, false)];
      }
    }
    return [];
  },
});
