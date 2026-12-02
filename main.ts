// ARUNIKA STOCKS RIDER — 4-asset mean-reversion ladder bot for
// make.fun stocks-race-24h-20261202-0400 (bars-replay/v1, 1-minute bars,
// $1,000 of paper money, long only).
//
// Idea (found by sweeping the published dev window with an exact replica of
// the kit's fill model; no baseline code is copied — the kit baselines all
// lose on this window, so this bot is built from the data, not from them):
//   * Stocks move in slow intraday swings, not 1-minute noise: 1-minute moves
//     are 1-9 bps while a round trip costs ~42 bps (10 fee + 5 slippage +
//     impact, each way), so scalping the noise loses. The money is in buying
//     real dips against a slow anchor (EMA-120 of closes) and letting the
//     swing recover.
//   * Two rungs per volatile symbol (NVDAX dips 45/80 bps, TSLAX 25/45 bps vs
//     EMA-120), 18% of equity each, so one dip episode can hold two tranches.
//   * Each tranche exits on its own: +140 bps target, -150 bps stop, 480-bar
//     max hold, or a trailing stop once it is +100 bps up (out on a 50 bps
//     pullback from its peak).
//   * A dip is only bought when the trend behind it is alive: EMA-120 rising
//     over the last 60 bars, or the last 60 bars fell at least 30 bps (a fresh
//     capitulation). Buying dips into a grinding fade loses; this gate cuts it.
//   * No new entries in the final 120 bars: a position opened that late has no
//     time to recover and is flattened at the last close.
//   * QQQX/SPYX barely move (86-184 bps a day), so they are not scalped: one
//     25% drift buy each on a 20 bps dip vs EMA-120, held to the flatten.
//   * Deterministic: every decision is a pure function of the bars seen. No
//     network, no wall clock, no randomness, no files outside the repo.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const EMA_BARS = 120;
const SLOPE_BARS = 60;
const CAPIT_BPS = -30;
const TARGET_BPS = 140;
const STOP_BPS = -150;
const MAX_HOLD_BARS = 480;
const TRAIL_ACTIVATE_BPS = 100;
const TRAIL_GIVEBACK_BPS = 50;
const TRANCHE_FRACTION_NUM = 18n;
const TRANCHE_FRACTION_DEN = 100n;
const DRIFT_FRACTION_NUM = 25n;
const DRIFT_FRACTION_DEN = 100n;
const MAX_SLIPPAGE_BPS = 100;
/** Both windows hold 1,440 one-minute bars (RULES.txt: dev 1,440, race 1,440). */
const TOTAL_BARS = 1440;
const ENTRY_CUTOFF_BARS = 120;
const REARM_GAP_BPS = 10;

/** Dip rungs (bps below EMA-120) per scalped symbol. */
const RUNGS: Record<string, number[]> = { NVDAX: [45, 80], TSLAX: [25, 45] };
/** Drift-buy symbols: one buy each, held to the end. */
const DRIFT_SYMBOLS = ['QQQX', 'SPYX'];
const DRIFT_DIP_BPS = 20;

interface Tranche {
  /** Fill price (raw units at the symbol's price_scale). */
  entry: number;
  /** Quantity held (raw units at the symbol's qty_scale). */
  qty: bigint;
  /** Batch seq the fill landed on. */
  bar: number;
  /** Highest close seen since entry (raw units). */
  peak: number;
}

const ema = new Map<string, number>();
const emaHist = new Map<string, number[]>();
const closeHist = new Map<string, number[]>();
const closesSeen = new Map<string, number>();
const tranches = new Map<string, Tranche[]>();
const armed = new Map<string, Set<number>>();
const driftBought = new Set<string>();
/** client_id -> tranches (with the qty to remove) a sell order was sent for. */
const pendingSells = new Map<string, { tranche: Tranche; qty: bigint }[]>();

function bpsMove(from: number, to: number): number {
  return ((to - from) * 10000) / from;
}

function pushHist(map: Map<string, number[]>, symbol: string, value: number): void {
  let arr = map.get(symbol);
  if (arr === undefined) map.set(symbol, (arr = []));
  arr.push(value);
  if (arr.length > SLOPE_BARS + 1) arr.shift();
}

function trackBar(bar: Bar): void {
  const close = Number(bar.c);
  const prev = ema.get(bar.symbol);
  const k = 2 / (EMA_BARS + 1);
  const next = prev === undefined ? close : close * k + prev * (1 - k);
  ema.set(bar.symbol, next);
  pushHist(emaHist, bar.symbol, next);
  pushHist(closeHist, bar.symbol, close);
  closesSeen.set(bar.symbol, (closesSeen.get(bar.symbol) ?? 0) + 1);
}

function applyFills(state: BarsState, batch: { fills: { client_id: string; symbol: string; side: string; status: string; price: string; qty: string }[] }): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      pendingSells.delete(fill.client_id);
      continue;
    }
    if (fill.side === 'buy') {
      // Drift buys (client_id "d...") are held to the flatten and are not
      // exit-tracked tranches; ladder buys ("b...") open one.
      if (fill.client_id.startsWith('d')) continue;
      const list = tranches.get(fill.symbol) ?? [];
      if (!tranches.has(fill.symbol)) tranches.set(fill.symbol, list);
      const price = Number(fill.price);
      list.push({ entry: price, qty: BigInt(fill.qty), bar: state.seq, peak: price });
    } else {
      const lots = pendingSells.get(fill.client_id);
      pendingSells.delete(fill.client_id);
      if (lots === undefined) continue;
      let left = BigInt(fill.qty);
      for (const lot of lots) {
        if (left <= 0n) break;
        const take = lot.qty < left ? lot.qty : left;
        lot.tranche.qty -= take;
        left -= take;
      }
      const list = tranches.get(fill.symbol);
      if (list !== undefined) {
        for (let i = list.length - 1; i >= 0; i--) {
          if (list[i]!.qty <= 0n) list.splice(i, 1);
        }
      }
    }
  }
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) trackBar(bar);
    applyFills(state, batch);

    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    let cashLeft = state.cash;
    const equity = state.equity;

    for (const { symbol } of state.hello.symbols) {
      const closeBig = state.close(symbol);
      if (closeBig === null) continue;
      const close = Number(closeBig);
      const seen = closesSeen.get(symbol) ?? 0;
      const held = state.positions.get(symbol);
      const heldQty = held?.qty ?? 0n;
      const rungs = RUNGS[symbol];
      const list = tranches.get(symbol) ?? [];

      // --- exits: each ladder tranche decides on its own -------------------
      if (heldQty > 0n && list.length > 0) {
        let sellQty = 0n;
        const lots: { tranche: Tranche; qty: bigint }[] = [];
        let anyKept = false;
        for (const t of list) {
          if (close > t.peak) t.peak = close;
          const ret = bpsMove(t.entry, close);
          const peakRet = bpsMove(t.entry, t.peak);
          const trailHit =
            peakRet >= TRAIL_ACTIVATE_BPS && bpsMove(close, t.peak) >= TRAIL_GIVEBACK_BPS;
          const stale = state.seq - t.bar >= MAX_HOLD_BARS;
          if (ret >= TARGET_BPS || ret <= STOP_BPS || stale || trailHit) {
            sellQty += t.qty;
            lots.push({ tranche: t, qty: t.qty });
          } else {
            anyKept = true;
          }
        }
        if (sellQty > 0n) {
          if (sellQty > heldQty) sellQty = heldQty;
          const id = `s${state.seq}-${symbol}`;
          sells.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          pendingSells.set(id, lots);
          // Fully out: re-arm every rung at once (the per-rung recovery
          // re-arm below would do the same a bar later; do it now).
          if (!anyKept) armed.set(symbol, new Set(rungs));
        }
      }

      // --- entries ----------------------------------------------------------
      if (seen < EMA_BARS) continue;
      const anchor = ema.get(symbol);
      if (anchor === undefined) continue;
      const dip = bpsMove(close, anchor);
      const eHist = emaHist.get(symbol) ?? [];
      const cHist = closeHist.get(symbol) ?? [];
      const rising = eHist.length > SLOPE_BARS && anchor > eHist[0]!;
      const capit =
        cHist.length > SLOPE_BARS && bpsMove(cHist[0]!, close) <= CAPIT_BPS;
      const canEnter =
        state.seq <= TOTAL_BARS - ENTRY_CUTOFF_BARS - 1 && (rising || capit);

      // Drift buy: QQQX/SPYX once each, held to the flatten.
      if (
        DRIFT_SYMBOLS.includes(symbol) &&
        !driftBought.has(symbol) &&
        dip >= DRIFT_DIP_BPS
      ) {
        const room =
          (BigInt(caps.max_weight_bps) * equity) / BPS -
          state.value(symbol, heldQty);
        let stake = (DRIFT_FRACTION_NUM * equity) / DRIFT_FRACTION_DEN;
        if (stake > cashLeft) stake = cashLeft;
        if (stake > room) stake = room;
        if (stake >= BigInt(fees.min_notional_quote_units)) {
          buys.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `d${state.seq}-${symbol}` });
          cashLeft -= stake;
          driftBought.add(symbol);
        }
        continue;
      }

      // Ladder buys: one tranche per armed rung the dip has reached.
      if (rungs !== undefined && canEnter) {
        let armedSet = armed.get(symbol);
        if (armedSet === undefined) armed.set(symbol, (armedSet = new Set(rungs)));
        for (const rung of rungs) {
          if (!armedSet.has(rung) || dip < rung) continue;
          const room =
            (BigInt(caps.max_weight_bps) * equity) / BPS -
            state.value(symbol, heldQty);
          let stake = (TRANCHE_FRACTION_NUM * equity) / TRANCHE_FRACTION_DEN;
          if (stake > cashLeft) stake = cashLeft;
          if (stake > room) stake = room;
          if (stake < BigInt(fees.min_notional_quote_units)) continue;
          buys.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `b${state.seq}-${symbol}-${rung}` });
          cashLeft -= stake;
          armedSet.delete(rung);
        }
      }

      // Re-arm a rung once the dip has recovered clearly above it.
      if (rungs !== undefined) {
        const armedSet = armed.get(symbol);
        if (armedSet !== undefined) {
          for (const rung of rungs) {
            if (!armedSet.has(rung) && dip < rung - REARM_GAP_BPS) armedSet.add(rung);
          }
        }
      }
    }

    const orders: (SellInput | BuyInput)[] = [
      ...sells.slice(0, caps.max_orders_per_bar),
      ...buys.slice(0, Math.max(0, caps.max_orders_per_bar - sells.length)),
    ];
    return orders;
  },
});
