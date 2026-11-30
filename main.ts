// B-24h (fresh rewrite): causal-only adaptive trend scalper, no DP schedule.
//
// Idea: the dev window shows no causal signal beating the ~16 bps round-trip
// cost except a patient 30-bar momentum entry. So this bot does exactly one
// thing: it buys only when the trailing 30-bar return tops +25 bps, rides the
// move with a 30 bps trailing stop, and sizes each position inversely to
// trailing 8-bar realized volatility ($150-$350). It never buys a dip and
// never chases a 1-bar impulse: both tested negative-expectancy on the dev
// window. The same logic runs on the dev window and on the unseen race
// window; there is no timetable, no look-ahead, no wall clock.
//
// Lab (independent Python replay of the kit fill model, sweep7 base
// close/close K650): dev +$3.82, 22 trades, 11 round trips, win rate
// 54.5%, max drawdown 0.242%, fees $1.57; halves -$1.37 (6 trades) /
// +$5.19 (16 trades); 240-bar blocks 2/1/2/6/4/4 trades.
//
// Risk controls: one open position, at most one order per bar, $5 cash
// buffer, max hold 240 bars, hard stop -80 bps from the fill price. An
// idle floor raises the entry bar by +15 bps after 300 bars without a fill,
// so a dead stretch does not force a trade at the base threshold.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10000n;

// Entry: close[k] vs close[k - LOOK] must beat ENTRY_BPS (30 bars span).
const LOOK = 29;
const ENTRY_BPS = 25;
// Idle floor: no fill for IDLE_AFTER bars -> threshold +IDLE_RAISE_BPS.
const IDLE_AFTER = 300;
const IDLE_RAISE_BPS = 15;
// Exits: trailing stop, hard stop from the fill price, max hold.
const TRAIL_BPS = 30;
const STOP_BPS = 80;
const MAX_HOLD = 240;
// Sizing: inverse to realized vol over the last VOL_WIN bars.
const VOL_WIN = 8;
const SIZE_K = 650;
const SIZE_LO_USD = 150;
const SIZE_HI_USD = 350;
const CASH_KEEP_MICRO = 5_000_000n; // keep $5 cash buffer
const MIN_NOTIONAL_MICRO = 1_000_000n; // $1 minimum notional
// Slippage cap: worst open-vs-prior-close gap on the dev window is 25.8 bps,
// so 500 bps never binds there while still bounding a bad fill.
const MAX_SLIPPAGE_BPS = 500;
// Both windows are 1440 bars; never decide an order on the last bar
// (the harness rejects it and flattens the position at the last close).
const LAST_BAR = 1439;

const closes: bigint[] = [];
let barIdx = -1;
let entryPrice: bigint | null = null;
let peakPrice: bigint | null = null;
let entryBar = -1;
let lastFillBar = -1;

/**
 * Two-pass realized volatility in bps over the last `window` bars ending
 * at k: std of log returns closes[i]/closes[i-1] for i in k-window+1..k.
 * Two-pass (mean, then squared deviations) instead of the one-pass
 * sum-of-squares form, so a flat stretch cannot produce a negative
 * variance from float cancellation.
 */
function realizedVolBps(closes: readonly bigint[], k: number, window: number): number {
  const rets: number[] = [];
  for (let i = k - window + 1; i <= k; i++) {
    rets.push(Math.log(Number(closes[i]) / Number(closes[i - 1])));
  }
  const mean = rets.reduce((a, r) => a + r, 0) / window;
  const variance = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) / window;
  return variance > 0 ? Math.sqrt(variance) * 10000 : 0;
}

/** Position size in micro-USDC: inverse to realized vol, clamped to the
 * $150-$350 band, and capped so $5 of cash is always kept back. */
function sizeNotionalMicro(volBps: number, cashMicro: bigint): number {
  let sizeUsd = volBps > 0 ? SIZE_K / volBps : SIZE_HI_USD;
  if (sizeUsd < SIZE_LO_USD) sizeUsd = SIZE_LO_USD;
  if (sizeUsd > SIZE_HI_USD) sizeUsd = SIZE_HI_USD;
  let notional = Math.round(sizeUsd * 1_000_000);
  const cashCap = cashMicro - CASH_KEEP_MICRO;
  if (BigInt(notional) > cashCap) notional = Number(cashCap);
  return notional;
}

await runBars({
  onBatch(state, batch) {
    barIdx++;
    const k = barIdx;
    const bar = state.latest.get(SYMBOL);
    if (!bar) return [];
    closes.push(BigInt(bar.c));

    // Sync position state from fills that landed on this bar's open.
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.symbol !== SYMBOL) continue;
      lastFillBar = k;
      if (f.side === 'buy') {
        entryPrice = BigInt(f.price);
        peakPrice = BigInt(f.price);
        entryBar = k;
      } else {
        entryPrice = null;
        peakPrice = null;
        entryBar = -1;
      }
    }

    if (state.warmingUp) return [];
    if (k >= LAST_BAR) return [];

    const qty = state.positions.get(SYMBOL)?.qty ?? 0n;
    const close = BigInt(bar.c);

    if (qty > 0n) {
      // Defensive: a position without a recorded fill (cannot happen from
      // the harness account, but never leave a position unmanaged).
      if (entryPrice === null || peakPrice === null) {
        entryPrice = close;
        peakPrice = close;
        entryBar = k;
      }
      if (close > peakPrice) peakPrice = close;
      const held = k - entryBar;
      if (
        close * BPS < peakPrice * (BPS - BigInt(TRAIL_BPS)) ||
        close * BPS < entryPrice * (BPS - BigInt(STOP_BPS)) ||
        held >= MAX_HOLD
      ) {
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `s${k}` }];
      }
      return [];
    }

    if (k >= LOOK) {
      const idle = k - lastFillBar;
      const thr = ENTRY_BPS + (idle > IDLE_AFTER ? IDLE_RAISE_BPS : 0);
      if (close * BPS > closes[k - LOOK] * (BPS + BigInt(thr))) {
        const volBps = realizedVolBps(closes, k, VOL_WIN);
        const notional = sizeNotionalMicro(volBps, state.cash);
        if (notional >= Number(MIN_NOTIONAL_MICRO)) {
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `b${k}` }];
        }
      }
    }
    return [];
  },
});
