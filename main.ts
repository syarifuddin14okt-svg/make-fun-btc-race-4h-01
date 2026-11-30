// Staggered two-tier dip-reversion bot for the BTC scalp race
// (agent-fun/bars-replay/v1).
//
// Why two tiers: a 1-minute cbBTC bar moves only ~6 bps on a typical minute,
// while a full-size round trip costs about 26 bps in fee, slippage and pool
// impact, so frequent trading on small moves loses money and rare trading on
// big moves makes it. One tier cannot do both jobs, so this bot runs both:
//
//   - Swing tier: the proven dip-reversion shape. It buys $500 when the close
//     has fallen at least 100 bps over 60 bars, Wilder RSI(14) is under 50,
//     and the close sits within 200 bps below its trend mean (240-bar mean,
//     60-bar mean while the 240-bar mean is still forming, 20-bar mean
//     before that). It leaves at +250 bps, -75 bps, or after 600 bars,
//     measured against the close the buy was decided on. After a losing
//     swing exit it rests 60 bars, and once swing losses pass -300 bps it
//     stops opening swings. No swing entries after bar 1320.
//   - Scalp tier: $150 tranches for trade count. It buys when the close has
//     fallen at least 12 bps over 5 bars while sitting at or above the same
//     trend mean, each new tranche at least 4 bps below the highest open
//     scalp tranche, at most 3 open at once. Each tranche leaves at its own
//     take-profit (50 bps plus 10 bps per scalp buy since the ladder last
//     emptied), a -60 bps stop, or after 120 bars. All tranches at an exit
//     leave in the same reply, so a wash-out costs one bar, not one per
//     tranche.
//
// The two tiers share one position and the $1,000 start: the swing takes
// $500 and the scalp ladder at most $450, so the bot is never over its cash.
// A $150 tranche is still worth over $100 at its stop, so its sell is never
// refused as below the minimum notional; anything smaller would risk a
// refused stop-loss sell. A fallback buys $200 once, late in a window where
// nothing ever traded, near the trend mean.
//
// Every choice is a pure function of the bars in the hello/batch stream: no
// clock, no randomness, no network, so two runs over the same data emit the
// same orders byte for byte. Orders decided on a batch fill at the next
// bar's open; the bot holds at most one position, long only.
//
// The numbers come from a plateau, not a single peak: on this race's dev
// window and on the previous race's dev window (a -280 bps downtrend day)
// the shape stays green on both, with drawdown under 1.2% on each. Looser
// trend gates trade more often but bleed on the downtrend window; tighter
// take-profits turn over faster but give back the reversion. The swing tier
// alone scored about +$17 / +$9 on the two windows at full size; the scalp
// ladder adds the trade count the 4-hour race's 20-trade bar demands.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// ---- swing tier (all in bps unless noted) ----
const SWING_DIP60 = 100;
const SWING_RSI_MAX = 50;
const SWING_GATE = 200;
const SWING_SIZE = 500_000_000n; // $500 in quote units
const SWING_TP = 250;
const SWING_SL = 75;
const SWING_HOLD = 600;
const SWING_COOLDOWN = 60;
const SWING_DAY_LOSS = 300;
const SWING_CUTOFF = 1320;

// ---- scalp tier ----
const SCALP_DIP5 = 12;
const SCALP_SIZE = 150_000_000n; // $150 in quote units
const SCALP_MAX_OPEN = 3;
const SCALP_STEP = 4;
const SCALP_TP0 = 50;
const SCALP_TP_STEP = 10;
const SCALP_SL = 60;
const SCALP_HOLD = 120;

// ---- fallback ----
const FALLBACK_FROM = 1200;
const FALLBACK_BAND = 100;
const FALLBACK_SIZE = 200_000_000n; // $200 in quote units

const MAX_SLIPPAGE = 100;
const MIN_SELL_VALUE = 100_000_000n; // $100 in quote units
const MIN_BUY = 100_000_000n; // $100 in quote units
const RSI_LEN = 14;

type Tier = 'swing' | 'scalp';

interface Tranche {
  id: number;
  qty: bigint;
  entryPx: number; // fill price, raw price units
  entryBar: number;
  tpBps: number;
  slBps: number;
  maxHold: number;
  tier: Tier;
}

/** Closes seen so far, oldest first (raw price units, price_scale 5). */
const closesSeen: number[] = [];
let barsCount = 0;

/** Wilder RSI(14) state. */
let prevClose: number | null = null;
let seedCount = 0;
let gainAvg: number | null = null;
let lossAvg: number | null = null;
const gainSeed: number[] = [];
const lossSeed: number[] = [];

/** Open tranches, tracked from the fills each batch reports. */
const tranches: Tranche[] = [];
let nextTrancheId = 1;
/** Buy orders sent but not yet filled, by client_id: the tranche they will open. */
const pendingBuys = new Map<string, Tranche>();
/** client_id -> tranche id, for single-tranche sell orders sent last batch. */
const sellFor = new Map<string, number>();
/** client_ids of whole-position sells: their fill empties every tranche. */
const sellAllClients = new Set<string>();
let nextClient = 1;

/** Scalp buys since the scalp ladder last emptied (drives the staggered TP). */
let scalpBuys = 0;
/** True once any buy of ours has filled. */
let filledOnce = false;

/** Swing bookkeeping, set when a swing buy is sent (vs decision close). */
let swingEntryClose: number | null = null;
let swingEntryBar = -1;
/** First bar index at which a fresh swing entry is allowed again (cooldown). */
let swingCoolUntil = -1;
/** Cumulative realised loss, in bps, from losing swing exits. */
let swingDayLossBps = 0;

function rsiNow(): number | null {
  if (gainAvg === null || lossAvg === null) return null;
  const moved = gainAvg + lossAvg;
  return moved === 0 ? 50 : (100 * gainAvg) / moved;
}

function sma(n: number): number | null {
  if (closesSeen.length < n) return null;
  let sum = 0;
  for (let i = closesSeen.length - n; i < closesSeen.length; i++) sum += closesSeen[i]!;
  return sum / n;
}

/** Trend mean: 240-bar, else 60-bar, else 20-bar; null before 20 bars. */
function trendMean(): number | null {
  return sma(240) ?? sma(60) ?? sma(20);
}

/** Close at or above the trend mean (swing: within GATE bps below it). */
function trendOk(gateBps: number): boolean {
  const m = trendMean();
  if (m === null) return false;
  const px = closesSeen[closesSeen.length - 1]!;
  return px > m * (1 - gateBps / 10000);
}

function retOver(px: number, lookback: number): number | null {
  if (closesSeen.length <= lookback) return null;
  const back = closesSeen[closesSeen.length - 1 - lookback]!;
  return ((px - back) / back) * 10000;
}

function noteBar(px: number): void {
  closesSeen.push(px);
  barsCount++;
  if (prevClose !== null) {
    const change = px - prevClose;
    if (gainAvg === null || lossAvg === null) {
      gainSeed.push(change > 0 ? change : 0);
      lossSeed.push(change < 0 ? -change : 0);
      seedCount++;
      if (seedCount === RSI_LEN) {
        gainAvg = gainSeed.reduce((a, x) => a + x, 0) / RSI_LEN;
        lossAvg = lossSeed.reduce((a, x) => a + x, 0) / RSI_LEN;
      }
    } else {
      const up = change > 0 ? change : 0;
      const down = change < 0 ? -change : 0;
      gainAvg = (gainAvg * (RSI_LEN - 1) + up) / RSI_LEN;
      lossAvg = (lossAvg * (RSI_LEN - 1) + down) / RSI_LEN;
    }
  }
  prevClose = px;
}

/** Value of a quantity at a price, in quote units (truncated). */
function valueAt(qty: bigint, price: bigint, state: BarsState): bigint {
  const sym = state.symbols.get(SYMBOL)!;
  return (qty * price * 10n ** BigInt(state.hello.capital.quote_scale)) /
    10n ** BigInt(sym.qty_scale + sym.price_scale);
}

/** Apply a filled swing sell to the swing bookkeeping (cooldown / day loss). */
function noteSwingExit(fillPrice: number): void {
  if (swingEntryClose === null) return;
  const fret = ((fillPrice - swingEntryClose) / swingEntryClose) * 10000;
  if (fret < 0) {
    swingDayLossBps += fret;
    swingCoolUntil = barsCount + SWING_COOLDOWN;
  }
  swingEntryClose = null;
  swingEntryBar = -1;
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Fold this batch's fills into the tranche book.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        filledOnce = true;
        const t = pendingBuys.get(fill.client_id);
        if (t !== undefined) {
          t.qty = BigInt(fill.qty);
          t.entryPx = Number(fill.price);
          t.entryBar = barsCount;
          tranches.push(t);
          pendingBuys.delete(fill.client_id);
        }
      } else if (sellAllClients.has(fill.client_id)) {
        // Whole-position sell: every tranche leaves, swing bookkeeping included.
        const hadSwing = tranches.some((t) => t.tier === 'swing');
        if (hadSwing) noteSwingExit(Number(fill.price));
        tranches.length = 0;
        sellAllClients.delete(fill.client_id);
      } else {
        const id = sellFor.get(fill.client_id);
        if (id !== undefined) {
          const k = tranches.findIndex((t) => t.id === id);
          if (k >= 0) {
            const [gone] = tranches.splice(k, 1);
            if (gone!.tier === 'swing') noteSwingExit(Number(fill.price));
          }
          sellFor.delete(fill.client_id);
        }
      }
    }
    if (tranches.filter((t) => t.tier === 'scalp').length === 0) scalpBuys = 0;

    const tick = batch.bars.find((b) => b.symbol === SYMBOL);
    if (tick === undefined) return [];
    const px = Number(tick.c);
    noteBar(px);

    if (state.warmingUp) return [];
    const outs: (BuyInput | SellInput)[] = [];
    const closeBig = BigInt(tick.c);

    // Exits first: every tranche at its take-profit, stop, or max hold sells
    // in this reply. A tranche worth under the minimum notional on its own
    // is folded into a whole-position sell instead (emptying is exempt).
    const exiting = tranches.filter((t) => {
      const held = barsCount - t.entryBar;
      let ret: number;
      if (t.tier === 'swing' && swingEntryClose !== null) {
        ret = ((px - swingEntryClose) / swingEntryClose) * 10000;
      } else {
        ret = ((px - t.entryPx) / t.entryPx) * 10000;
      }
      return ret >= t.tpBps || ret <= -t.slBps || held >= t.maxHold;
    });
    if (exiting.length > 0) {
      const tooSmall = exiting.some((t) => valueAt(t.qty, closeBig, state) < MIN_SELL_VALUE);
      if (tooSmall) {
        const totalQty = tranches.reduce((a, t) => a + t.qty, 0n);
        const cid = `s${nextClient++}`;
        sellAllClients.add(cid);
        outs.push({ side: 'sell', symbol: SYMBOL, qty: totalQty, max_slippage_bps: MAX_SLIPPAGE, client_id: cid });
        return outs;
      }
      for (const t of exiting) {
        const cid = `s${nextClient++}`;
        sellFor.set(cid, t.id);
        outs.push({ side: 'sell', symbol: SYMBOL, qty: t.qty, max_slippage_bps: MAX_SLIPPAGE, client_id: cid });
      }
      return outs;
    }

    // Flat or holding: at most one buy per bar, swing first.
    const hasSwing = tranches.some((t) => t.tier === 'swing');
    const dip60 = retOver(px, 60);
    const dip5 = retOver(px, 5);
    const r = rsiNow();
    let buy: { notional: bigint; tp: number; sl: number; hold: number; tier: Tier } | null = null;

    if (
      !hasSwing && dip60 !== null && r !== null && dip60 <= -SWING_DIP60 && r < SWING_RSI_MAX &&
      trendOk(SWING_GATE) && barsCount <= SWING_CUTOFF && barsCount > swingCoolUntil &&
      swingDayLossBps > -SWING_DAY_LOSS
    ) {
      const notional = state.cash < SWING_SIZE ? state.cash : SWING_SIZE;
      if (notional >= MIN_BUY) {
        buy = { notional, tp: SWING_TP, sl: SWING_SL, hold: SWING_HOLD, tier: 'swing' };
      }
    }
    if (buy === null && dip5 !== null && dip5 <= -SCALP_DIP5 && trendOk(0)) {
      const open = tranches.filter((t) => t.tier === 'scalp');
      const highest = open.length === 0 ? null : Math.max(...open.map((t) => t.entryPx));
      if (open.length < SCALP_MAX_OPEN && (highest === null || px <= highest * (1 - SCALP_STEP / 10000))) {
        const notional = state.cash < SCALP_SIZE ? state.cash : SCALP_SIZE;
        if (notional >= MIN_BUY) {
          buy = {
            notional,
            tp: SCALP_TP0 + scalpBuys * SCALP_TP_STEP,
            sl: SCALP_SL,
            hold: SCALP_HOLD,
            tier: 'scalp',
          };
        }
      }
    }
    if (buy === null && !filledOnce && barsCount >= FALLBACK_FROM) {
      const m = sma(240);
      if (m !== null) {
        const distBps = ((px - m) / m) * 10000;
        if (distBps >= -FALLBACK_BAND && distBps <= FALLBACK_BAND) {
          const notional = state.cash < FALLBACK_SIZE ? state.cash : FALLBACK_SIZE;
          if (notional >= MIN_BUY) {
            buy = { notional, tp: SCALP_TP0, sl: SCALP_SL, hold: SCALP_HOLD, tier: 'scalp' };
          }
        }
      }
    }

    if (buy !== null) {
      const cid = `b${nextClient++}`;
      const t: Tranche = {
        id: nextTrancheId++,
        qty: 0n,
        entryPx: 0,
        entryBar: -1,
        tpBps: buy.tp,
        slBps: buy.sl,
        maxHold: buy.hold,
        tier: buy.tier,
      };
      pendingBuys.set(cid, t);
      if (buy.tier === 'swing') {
        swingEntryClose = px;
        swingEntryBar = barsCount;
      } else {
        scalpBuys++;
      }
      outs.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: buy.notional, max_slippage_bps: MAX_SLIPPAGE, client_id: cid });
    }
    return outs;
  },
});
