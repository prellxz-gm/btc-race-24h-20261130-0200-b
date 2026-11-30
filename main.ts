// B-24h: causal-only adaptive trend scalper for cbBTC/USDC, 1-minute bars.
//
// Design (written fresh from RULES.txt + the kit SDK; no DP schedule, no
// foresight, no offline-fitted timetable — every decision uses only bars
// already closed when the batch arrives):
//
//   * Regime = the 30-bar log return R30 (causal). Uptrend when R30 > +25 bps:
//     the dev window's own statistics say a +30 bps 30-bar move is followed
//     by +15.2 bps on average over the next 30 bars, while shorter horizons
//     are noise (lag-1 autocorr +0.05, 5-bar momentum ~0) and dips versus
//     EMA30 keep falling (-11.7 bps over the next 20 bars), so mean
//     reversion was tested and is deliberately NOT traded here.
//   * Entry: buy whenever flat and R30 > +25 bps (re-entry allowed right
//     after a trailing exit while the trend persists — the impulse leg).
//   * Exit: trailing stop 30 bps below the highest close since entry,
//     hard stop -80 bps versus the fill price, max hold 240 bars.
//   * Size is volatility-adaptive: 250 USD scaled by 6 bps / trailing
//     30-bar return volatility, clamped to [150, 350] USD. Smaller size in
//     wild bars keeps the constant-product impact (a/D) low; larger size in
//     quiet bars keeps a trade worth taking. Round trip at 250 USD costs
//     roughly 4 bps fee + 2 bps slippage + ~4 bps impact per leg.
//   * Activity floor: if no buy has been sent for 300 bars, the entry
//     threshold drops to +15 bps at 150 USD, so the bot cannot sit out a
//     whole quiet/down window and miss the race guardrail (>= 1 trade).
//     It is still momentum-only — never a dip buy.
//
// All money math is bigint micro-USDC; all signal math is float log
// prices (deterministic: same input bars, same output, every run).

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10000;
// Entry threshold in bps of 30-bar log return (main regime).
const TREND_BPS = 25;
// Entry threshold while the activity floor is armed.
const FLOOR_BPS = 15;
// Bars without a buy before the floor arms.
const FLOOR_IDLE_BARS = 300;
// Trailing-stop distance in bps below the peak close since entry.
const TRAIL_BPS = 30;
// Hard stop in bps versus the fill price.
const STOP_BPS = 80;
// Longest hold in bars.
const MAX_HOLD_BARS = 240;
// Volatility-adaptive sizing (USD): base * (6 / rv30), clamped.
const SIZE_BASE_USD = 250;
const SIZE_MIN_USD = 150;
const SIZE_MAX_USD = 350;
const FLOOR_SIZE_USD = 150;
// Generous slippage bound so a volatile open never rejects a fill for
// slippage; the fill still pays only its real fee + slippage + impact.
const MAX_SLIPPAGE_BPS = 200;
const MIN_NOTIONAL = 100_000_000n; // 100 USDC in micro-USDC

// Log closes (natural log of the raw close price) in bar order.
const logCloses: number[] = [];
// Fill price (raw units) of the open position, from the batch fills.
let entryFillRaw: bigint | null = null;
// Highest log close since entry (for the trailing stop).
let peakLog = -Infinity;
// Bars held (decision bars since the buy was decided).
let holdBars = 0;
// Seq of the last buy order sent (-1e9 = never, so the floor is armed
// at the start until the first buy, exactly as the offline sim had it).
let lastBuySeq = -1_000_000_000;
// True while we hold a position (synced from the account each batch).
let holding = false;

function r30(): number {
  const n = logCloses.length;
  if (n < 31) return 0;
  return (logCloses[n - 1] - logCloses[n - 31]) * BPS;
}

function rv30(): number {
  // Stdev of the last 30 one-bar log returns, in bps.
  const n = logCloses.length;
  if (n < 31) return 0;
  let mean = 0;
  for (let i = n - 30; i < n; i++) mean += logCloses[i] - logCloses[i - 1];
  mean /= 30;
  let ss = 0;
  for (let i = n - 30; i < n; i++) {
    const d = logCloses[i] - logCloses[i - 1] - mean;
    ss += d * d;
  }
  return Math.sqrt(ss / 30) * BPS;
}

function adaptiveSizeUsd(rv: number): number {
  const scaled = (SIZE_BASE_USD * 6) / Math.max(rv, 1.5);
  return Math.min(SIZE_MAX_USD, Math.max(SIZE_MIN_USD, scaled));
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // Sync fills first: a buy fill sets the entry price, a sell clears it.
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.symbol !== SYMBOL) continue;
      if (f.side === 'buy') {
        entryFillRaw = BigInt(f.price);
        peakLog = Math.log(Number(f.price));
        holdBars = 0;
      } else if (f.side === 'sell') {
        entryFillRaw = null;
        peakLog = -Infinity;
        holdBars = 0;
      }
    }
    // Latest bar's close (there is exactly one symbol).
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) logCloses.push(Math.log(Number(bar.c)));

    const pos = state.positions.get(SYMBOL);
    holding = pos !== undefined && pos.qty > 0n;
    if (state.warmingUp) return [];
    if (logCloses.length < 31) return [];

    const close = state.close(SYMBOL);
    if (close === null) return [];
    const logClose = Math.log(Number(close));
    const r = r30();
    const idle = state.seq - lastBuySeq;
    const floorArmed = idle > FLOOR_IDLE_BARS;
    const threshold = floorArmed ? FLOOR_BPS : TREND_BPS;

    if (holding) {
      holdBars += 1;
      if (logClose > peakLog) peakLog = logClose;
      const trailBps = (peakLog - logClose) * BPS;
      let stopBps = Infinity;
      if (entryFillRaw !== null) {
        stopBps = (logClose - Math.log(Number(entryFillRaw))) * BPS;
      }
      if (trailBps >= TRAIL_BPS || stopBps <= -STOP_BPS || holdBars >= MAX_HOLD_BARS) {
        return [{ side: 'sell', symbol: SYMBOL, qty: pos!.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Flat: momentum entry only, never a dip buy.
    if (r > threshold) {
      const sizeUsd = floorArmed ? FLOOR_SIZE_USD : adaptiveSizeUsd(rv30());
      let notional = BigInt(Math.round(sizeUsd * 1_000_000));
      if (notional > state.cash) notional = state.cash;
      if (notional < MIN_NOTIONAL) return [];
      lastBuySeq = state.seq;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  },
});
