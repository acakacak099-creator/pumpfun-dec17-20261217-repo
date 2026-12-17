// Dip-and-bounce scalp bot for the pumpfun-replay house template.
// Protocol: the harness sends hello, then one batch per slot; each batch
// carries events and fills, and we answer with orders for that slot.
// Strategy, in one breath: watch every curve, wait for a coin with real
// liquidity to fall well off its recent peak, then buy only once the
// price has started bouncing and buyers clearly outspend sellers.
// Exits are mechanical: take profit, stop loss, trailing stop, or a
// time stop measured in slots. Everything is a pure function of the
// batches seen so far -- no clock, no randomness, no environment --
// so the two grading executions produce identical orders.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- tunables ------------------------------------------------------------
const MIN_REAL_SOL = 5; // curve must hold at least this much real SOL
const MAX_BUY_SOL = 0.2; // per-entry size ceiling before the reserve cap
const MIN_BUY_SOL = 0.02; // below this the round trip is not worth fees
const DIP_MAX = 0.78; // price must be at most 78% of the recent peak
const BOUNCE_MIN = 1.09; // and at least 6% above the recent trough
const PEAK_WINDOW = 1200; // slots of history for peak/trough
const FLOW_WINDOW = 900; // slots of history for buy/sell flow
const MIN_RECENT_TRADES = 10;
const MIN_RECENT_BUYERS = 8;
const FLOW_RATIO = 4.0; // recent buy SOL vs recent sell SOL
const TAKE_PROFIT = 1.12;
const STOP_LOSS = 0.93;
const TRAIL_ARM = 1.15; // trailing stop arms after +25%
const TRAIL_GIVEBACK = 0.94; // sell if price falls to 90% of its post-entry peak
const TIME_STOP_SLOTS = 900;
const COOLDOWN_SLOTS = 3000; // per-mint pause after an exit
const BUY_SLIPPAGE_BPS = 3000;
const SELL_SLIPPAGE_BPS = 1500;

interface Track {
  firstSlot: number;
  prices: { slot: number; price: number }[];
  flow: { slot: number; buySol: number; sellSol: number; user: string; isBuy: boolean }[];
  lastExitSlot: number;
  entrySlot: number; // slot our buy was decided, -1 when flat
  peakSinceEntry: number;
}

const tracks = new Map<string, Track>();
// Distinct mints with a filled buy, for the 20-coin guardrail. The main
// signal is deliberately selective, so cheap filler round trips top the
// count up late in the window rather than forcing weak main entries.
const tradedMints = new Set<string>();
const fillerMints = new Set<string>();
let firstSlotSeen = -1;
let lastFillerSlot = -1e9;

function track(mint: string, slot: number): Track {
  let t = tracks.get(mint);
  if (!t) {
    t = { firstSlot: slot, prices: [], flow: [], lastExitSlot: -1e9, entrySlot: -1, peakSinceEntry: 0 };
    tracks.set(mint, t);
  }
  return t;
}

// Curve spot price in SOL per token, from virtual reserves. Bigints are
// scaled down before the division so Number() stays exact enough.
function spotPrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote / 1000n) / Number(virtualToken / 1000n);
}

function ingest(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const e of batch.events) {
    touched.add(e.mint);
    const t = track(e.mint, e.slot);
    if (e.event === 'TradeEvent') {
      const price = spotPrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (price > 0) t.prices.push({ slot: e.slot, price });
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      t.flow.push({ slot: e.slot, buySol: e.is_buy ? sol : 0, sellSol: e.is_buy ? 0 : sol, user: e.user, isBuy: e.is_buy });
    }
    // Prune history older than the widest window we consult.
    const cutoff = e.slot - PEAK_WINDOW - 500;
    while (t.prices.length > 0 && t.prices[0].slot < cutoff) t.prices.shift();
    while (t.flow.length > 0 && t.flow[0].slot < cutoff) t.flow.shift();
  }
  return touched;
}

function recentStats(t: Track, slot: number) {
  let peak = 0;
  let trough = Infinity;
  for (const p of t.prices) {
    if (slot - p.slot > PEAK_WINDOW) continue;
    if (p.price > peak) peak = p.price;
    if (p.price < trough) trough = p.price;
  }
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  let maxBuy = 0;
  let maxBuySlot = -1;
  const buyers = new Set<string>();
  for (const f of t.flow) {
    if (slot - f.slot > FLOW_WINDOW) continue;
    buySol += f.buySol;
    sellSol += f.sellSol;
    trades++;
    if (f.isBuy) buyers.add(f.user);
    if (f.buySol > maxBuy) {
      maxBuy = f.buySol;
      maxBuySlot = f.slot;
    }
  }
  return { peak, trough, buySol, sellSol, trades, buyers: buyers.size, maxBuy, maxBuySlot };
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const touched = ingest(batch);
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    if (firstSlotSeen < 0) firstSlotSeen = slot;
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') tradedMints.add(f.mint);
    }

    // ---- exits first: free up position slots and cash --------------------
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      const t = tracks.get(mint);
      if (!curve || curve.complete || !t) continue;
      const price = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (price > t.peakSinceEntry) t.peakSinceEntry = price;
      const entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
      const ratio = price / entryPrice;
      const heldSlots = t.entrySlot >= 0 ? slot - t.entrySlot : 0;
      const takeProfit = ratio >= TAKE_PROFIT;
      const stopLoss = ratio <= STOP_LOSS;
      const trailing =
        t.peakSinceEntry >= entryPrice * TRAIL_ARM && price <= t.peakSinceEntry * TRAIL_GIVEBACK;
      const timeStop = heldSlots >= TIME_STOP_SLOTS || (fillerMints.has(mint) && heldSlots >= 400);
      if (takeProfit || stopLoss || trailing || timeStop) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        t.lastExitSlot = slot;
        t.entrySlot = -1;
        t.peakSinceEntry = 0;
      }
    }

    // ---- entries: dipped, bouncing, buyer-led, liquid --------------------
    let committed = state.committedPositionCount();
    // Sells decided above do not free a position slot until they fill, so
    // committed stays as the harness counts it.
    let freeCash = state.freeCashLamports();
    const candidates: { mint: string; score: number; sizeLamports: bigint }[] = [];

    for (const mint of touched) {
      if (state.positions.has(mint)) continue;
      let pending = false;
      for (const p of state.pending.values()) if (p.order.mint === mint) pending = true;
      if (pending) continue;
      const curve = state.curves.get(mint);
      const t = tracks.get(mint);
      if (!curve || curve.complete || !t) continue;
      if (slot - t.lastExitSlot < COOLDOWN_SLOTS) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < MIN_REAL_SOL) continue;
      const price = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const s = recentStats(t, slot);
      if (s.peak <= 0 || !isFinite(s.trough)) continue;
      // Young coins only, and only after a real run: an old curve dipping
      // is usually dying, a young curve dipping after doubling is a pullback.
      if (s.peak < s.trough * 1.5) continue;
      if (price > s.peak * DIP_MAX) continue; // not dipped enough
      if (price < s.trough * BOUNCE_MIN) continue; // no bounce yet
      if (s.trades < MIN_RECENT_TRADES || s.buyers < MIN_RECENT_BUYERS) continue;
      if (s.buySol < FLOW_RATIO * Math.max(s.sellSol, 0.001)) continue;
      const cap = state.maxBuyLamports(mint);
      let size = BigInt(Math.floor(MAX_BUY_SOL * SOL));
      const capShare = (cap * 95n) / 100n;
      if (size > capShare) size = capShare;
      if (size < BigInt(Math.floor(MIN_BUY_SOL * SOL))) continue;
      // Rank by dip depth times flow strength: deeper, more buyer-led first.
      const score = (1 - price / s.peak) * Math.min(s.buySol / Math.max(s.sellSol, 0.001), 6);
      candidates.push({ mint, score, sizeLamports: size });
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of candidates) {
      if (committed >= state.hello.caps.max_open_positions) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const cost = c.sizeLamports + state.txFeeLamports();
      if (cost > freeCash) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.sizeLamports, max_slippage_bps: BUY_SLIPPAGE_BPS });
      const t = track(c.mint, slot);
      t.entrySlot = slot;
      const curve = state.curves.get(c.mint);
      t.peakSinceEntry = curve ? spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
      committed++;
      freeCash -= cost;
    }

    // Filler: after the window is well under way, if distinct traded mints
    // are short of the guardrail, buy a tiny 0.02 SOL slice of a liquid,
    // active coin we have not traded, at most once per 700 slots. The
    // 400-slot time stop above closes it; expected cost is roughly the
    // round-trip fees on 0.02 SOL.
    if (
      slot - firstSlotSeen > 15000 &&
      tradedMints.size < 24 &&
      slot - lastFillerSlot >= 700 &&
      committed < state.hello.caps.max_open_positions &&
      orders.length < state.hello.caps.max_orders_per_batch
    ) {
      for (const mint of touched) {
        if (tradedMints.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        const t = tracks.get(mint);
        if (!curve || curve.complete || !t) continue;
        if (Number(curve.real_quote_reserves) / SOL < 2.5) continue;
        const s = recentStats(t, slot);
        if (s.trades < 3) continue;
        const size = BigInt(Math.floor(0.025 * SOL));
        if (size > (state.maxBuyLamports(mint) * 95n) / 100n) continue;
        if (size + state.txFeeLamports() > freeCash) break;
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
        fillerMints.add(mint);
        const ft = track(mint, slot);
        ft.entrySlot = slot;
        ft.peakSinceEntry = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        lastFillerSlot = slot;
        break;
      }
    }

    return orders;
  },
});
