// Donchian Channel Breakout — tokenized-stocks race bot
// make.fun bounty stocks-race-24h-20261202-0400 ("Race a tokenized stock trading
// bot live for 24 hours"), protocol agent-fun/bars-replay/v1, Node 22.
//
// Strategy (long only, NVDAX + TSLAX; QQQX/SPYX sit out — their 60-bar moves
// barely exceed the ~42 bps round-trip cost):
//
//   Core leg — a Donchian channel breakout: when a symbol's close breaks above
//   its trailing 30-bar high by at least 20 bps AND the trailing 60-bar return
//   is at least +105 bps (a real hourly trend, not a dead-cat bounce), buy 30%
//   of equity. While the leg runs, pyramid Turtle-style: every fresh 30-bar
//   high at least 40 bps above the last add buys another 15% of equity, up to
//   the 50%-of-equity position cap. The leg exits whole when the close breaks
//   below the trailing 10-bar low or trails 120 bps off its peak close.
//
//   Midline probe — the trade-count engine: while flat, if the 30-bar channel
//   is wide (high-low >= 80 bps) and the 60-bar return is non-negative, a
//   close pulled back to within 40 bps above the channel midline buys a small
//   3%-of-equity probe. It exits at +40 bps over its entry close or -50 bps
//   under it — and if the close breaks out of the channel while a probe is
//   held, the probe converts into a core leg and rides with the pyramid rules.
//
// All arithmetic is integer (bigint, basis points). No floats, no wall clock,
// no environment reads, no randomness. Fills are reconciled from each batch's
// fills via client_id prefixes (c = core entry, a = pyramid add, p = probe),
// so bookkeeping always matches the harness. Max slippage 1000 bps on every
// order; at most one order per symbol per batch.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const TRADE = ['NVDAX', 'TSLAX'] as const;

/** Channel lookback for the breakout (bars). */
const CHANNEL_BARS = 30;
/** Lookback for the exit low (bars). */
const EXIT_BARS = 10;
/** Lookback for the trend filter (bars). */
const TREND_BARS = 60;
/** A breakout must clear the channel high by this much (bps). */
const MIN_BREAK_BPS = 20;
/** A core entry needs a trailing 60-bar return of at least this (bps). */
const TREND_MIN_BPS = 105;
/** Core leg trailing stop off the peak close (bps). */
const TRAIL_BPS = 120;
/** Core entry size (bps of equity). */
const CORE_SIZE_BPS = 3000;
/** A pyramid add must sit this far above the last add (bps). */
const ADD_STEP_BPS = 40;
/** Pyramid add size (bps of equity). */
const ADD_SIZE_BPS = 1500;
/** Position cap (bps of equity) — the harness cap, from hello. */
const MAX_POS_BPS = 5000;
/** Probe size (bps of equity). */
const PROBE_SIZE_BPS = 300;
/** A probe needs a channel at least this wide (bps). */
const PROBE_WIDTH_MIN_BPS = 80;
/** A probe buys at most this far above the channel midline (bps). */
const PROBE_MID_TOL_BPS = 40;
/** Probe profit target over its entry close (bps). */
const PROBE_TP_BPS = 40;
/** Probe stop under its entry close (bps). */
const PROBE_STOP_BPS = 50;
/** Max slippage on every order (bps). */
const MAX_SLIPPAGE_BPS = 1000;

/** (a - b) / b in basis points, integer (truncates toward zero). */
function bpsOf(a: bigint, b: bigint): number {
  return Number(((a - b) * 10000n) / b);
}

interface Leg {
  mode: 'core' | 'probe';
  /** Close of the bar on which the first buy filled. */
  entryClose: bigint;
  /** Close of the bar on which the last buy filled. */
  lastAddClose: bigint;
  /** Highest close seen while the leg is held. */
  peakClose: bigint;
}

/** Per-symbol bar history (closes, highs, lows), oldest first. */
const history = new Map<string, { c: bigint[]; h: bigint[]; l: bigint[] }>();
/** Open legs, by symbol. */
const legs = new Map<string, Leg>();

function hist(symbol: string): { c: bigint[]; h: bigint[]; l: bigint[] } {
  let h = history.get(symbol);
  if (h === undefined) {
    h = { c: [], h: [], l: [] };
    history.set(symbol, h);
  }
  return h;
}

/** Highest high / lowest low over the `n` bars before the latest one. */
function channelBefore(h: { h: bigint[]; l: bigint[] }, n: number): { hi: bigint; lo: bigint } | null {
  const len = h.h.length;
  if (len <= n) return null;
  let hi = 0n;
  let lo: bigint | null = null;
  for (let j = len - 1 - n; j < len - 1; j++) {
    if (h.h[j]! > hi) hi = h.h[j]!;
    const l = h.l[j]!;
    if (lo === null || l < lo) lo = l;
  }
  return { hi, lo: lo! };
}

await runBars({
  onBatch(state: BarsState, batch) {
    // 1. Record this batch's bars.
    for (const { symbol } of state.hello.symbols) {
      const bar = state.latest.get(symbol);
      if (bar === undefined) continue;
      const h = hist(symbol);
      h.c.push(BigInt(bar.c));
      h.h.push(BigInt(bar.h));
      h.l.push(BigInt(bar.l));
    }

    // 2. Reconcile fills: open legs from buys, update adds, drop emptied legs.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const close = state.close(fill.symbol);
      if (close === null) continue;
      const kind = fill.client_id.charAt(0);
      if (fill.side === 'buy') {
        const leg = legs.get(fill.symbol);
        if (leg === undefined) {
          legs.set(fill.symbol, {
            mode: kind === 'p' ? 'probe' : 'core',
            entryClose: close,
            lastAddClose: close,
            peakClose: close,
          });
        } else {
          leg.lastAddClose = close;
          if (close > leg.peakClose) leg.peakClose = close;
        }
      }
    }
    for (const [symbol] of legs) {
      if (!state.positions.has(symbol)) legs.delete(symbol);
    }
    // 3. Update peak closes.
    for (const [symbol, leg] of legs) {
      const close = state.close(symbol);
      if (close !== null && close > leg.peakClose) leg.peakClose = close;
    }

    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;

    for (const symbol of TRADE) {
      const close = state.close(symbol);
      if (close === null) continue;
      const h = hist(symbol);
      // Need 60 bars of history for the trend read (channel + 60-bar return).
      if (h.c.length <= TREND_BARS) continue;
      const ch = channelBefore(h, CHANNEL_BARS);
      if (ch === null) continue;
      const { hi, lo } = ch;
      const mid = (hi + lo) / 2n;
      const widthBps = bpsOf(hi, lo);
      const mom60 = bpsOf(close, h.c[h.c.length - 1 - TREND_BARS]!);
      const brokeOut = close > hi && bpsOf(close, hi) >= MIN_BREAK_BPS;
      const leg = legs.get(symbol);
      const held = state.positions.get(symbol);

      if (leg === undefined || held === undefined) {
        // Flat: core breakout entry, else a midline probe.
        if (brokeOut && mom60 >= TREND_MIN_BPS) {
          const room = state.weightRoom(symbol);
          let notional = (state.equity * BigInt(CORE_SIZE_BPS)) / BPS;
          if (notional > room) notional = room;
          if (notional >= 1_000_000n && notional < cashLeft) {
            orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `c-${batch.seq}-${symbol}` });
            cashLeft -= notional;
          }
        } else if (
          widthBps >= PROBE_WIDTH_MIN_BPS &&
          mom60 >= 0 &&
          close > lo &&
          close <= mid + (mid * BigInt(PROBE_MID_TOL_BPS)) / BPS
        ) {
          const notional = (state.equity * BigInt(PROBE_SIZE_BPS)) / BPS;
          if (notional >= 1_000_000n && notional < cashLeft) {
            orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `p-${batch.seq}-${symbol}` });
            cashLeft -= notional;
          }
        }
        continue;
      }

      if (leg.mode === 'probe') {
        // A breakout while probing converts the probe into a core leg.
        if (brokeOut) {
          leg.mode = 'core';
          continue;
        }
        const gain = bpsOf(close, leg.entryClose);
        if (gain >= PROBE_TP_BPS || gain <= -PROBE_STOP_BPS) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `x-${batch.seq}-${symbol}` });
        }
        continue;
      }

      // Core leg: exit on a break of the trailing exit low or the trailing stop.
      const exitCh = channelBefore(h, EXIT_BARS);
      const exitLow = exitCh !== null && close < exitCh.lo;
      const trailHit = bpsOf(close, leg.peakClose) <= -TRAIL_BPS;
      if (exitLow || trailHit) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `x-${batch.seq}-${symbol}` });
        continue;
      }
      // Pyramid: a fresh channel high far enough above the last add.
      if (brokeOut && bpsOf(close, leg.lastAddClose) >= ADD_STEP_BPS) {
        const room = state.weightRoom(symbol);
        let notional = (state.equity * BigInt(ADD_SIZE_BPS)) / BPS;
        if (notional > room) notional = room;
        if (notional >= 1_000_000n && notional < cashLeft) {
          orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `a-${batch.seq}-${symbol}` });
          cashLeft -= notional;
        }
      }
    }
    return orders;
  },
});
