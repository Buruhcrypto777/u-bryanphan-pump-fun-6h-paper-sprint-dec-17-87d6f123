// Extreme-velocity scalp with absorption-failure exits (original strategy).
//
// Idea, from studying the dev window's structure: a bonding-curve coin that
// has already multiplied ~3x from its first trade within ~60 slots, with at
// least six distinct buyers and almost no sell volume yet, sometimes keeps
// running for a short burst; most other entries (slow grinds, pullbacks,
// breakouts after a long life) bled fees in backtests. So this bot only
// chases that narrow burst, exits very quickly (tight stop, early trailing
// stop, modest take-profit, short time stop, and a flow exit when sells
// start overwhelming buys), and otherwise keeps stakes tiny: a breadth
// tier trades small clips of weaker momentum purely so the run clears the
// 20-coin round-trip guardrail without paying much for it.
//
// Sizing is capped by the harness order cap (1% of real reserve) and by a
// per-coin budget; winners may be pyramided once they are +20% up. An
// equity guardrail shrinks stakes if the account draws down, well before
// the 50% competition limit. Everything is deterministic: no randomness,
// no clock, ties broken by mint address.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry tiers -----------------------------------------------------------
const MAX_AGE_SLOTS = 60; // burst must happen right after launch
const STRONG_MIN_MULT = 3.0; // price vs first-trade price
const STRONG_MIN_REAL_SOL = 5;
const STRONG_MAX_REAL_SOL = 55; // too close to graduation: fills get rejected
const STRONG_MIN_BUYERS = 6;
const STRONG_MAX_SELL_SHARE = 0.02; // almost no distribution yet
const STRONG_MAX_DD_FROM_PEAK = 0.15;
const STRONG_STAKE_SOL = 0.45;

const WEAK_MIN_MULT = 1.4;
const WEAK_MIN_REAL_SOL = 8;
const WEAK_MIN_BUYERS = 4;
const WEAK_MAX_SELL_SHARE = 0.25;
const WEAK_MAX_DD_FROM_PEAK = 0.2;
const WEAK_STAKE_SOL = 0.03; // breadth clip: counted, but cheap
const PACE_CAP = 24; // counted mints we aim for (guardrail is 20)
const PACE_DIVISOR = 1500; // target grows ~1 mint per 1500 slots

// ---- exits -----------------------------------------------------------------
const STOP = 0.04;
const TAKE = 0.2;
const TRAIL_ACTIVATE = 0.08;
const TRAIL = 0.05;
const TIME_STOP_SLOTS = 200;
const TIME_MIN_GAIN = 0.1;
const FLOW_WINDOW = 50;
const FLOW_MIN_AGE = 20;

// ---- pyramiding / risk ------------------------------------------------------
const ADD_GAIN = 0.2;
const ADD_GAP_SLOTS = 30;
const MAX_ADDS = 4;
const MAX_COST_SOL = 1.2;
const BUY_SLIPPAGE_BPS = 400; // do not chase a burst that ran away in latency
const SELL_SLIPPAGE_BPS = 3000; // exits must get out
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL guardrail clip

interface MintState {
  createSlot: number | null;
  firstPrice: number | null;
  price: number;
  peak: number;
  realSol: number;
  buyers: Set<string>;
  buyVolSol: number;
  sellVolSol: number;
  complete: boolean;
  lastTradeSlot: number;
  recent: { slot: number; isBuy: boolean; volSol: number }[];
}

interface HeldState {
  entrySlot: number;
  peak: number;
  adds: number;
  lastAddSlot: number;
}

const mints = new Map<string, MintState>();
const held = new Map<string, HeldState>();
const tradedCounted = new Set<string>(); // mints with a filled buy >= 0.01 SOL
const attempted = new Set<string>(); // mints we already decided to enter once
const tombstones = new Set<string>(); // pruned mints: never re-enter as "new"
let firstBatchSlot: number | null = null;

function freshMint(): MintState {
  return {
    createSlot: null,
    firstPrice: null,
    price: 0,
    peak: 0,
    realSol: 0,
    buyers: new Set(),
    buyVolSol: 0,
    sellVolSol: 0,
    complete: false,
    lastTradeSlot: -1,
    recent: [],
  };
}

function priceOf(virtualQuote: string, virtualToken: string): number {
  const vt = Number(virtualToken);
  return vt > 0 ? Number(virtualQuote) / vt : 0; // lamports per raw token unit
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstBatchSlot === null) firstBatchSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold fills: remember counted mints and position entry times.
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status !== 'filled') {
        attempted.delete(fill.mint); // rejected/failed: may retry while it still qualifies
      }
      if (fill.side === 'buy' && fill.status === 'filled') {
        if (BigInt(fill.quote_lamports) >= MIN_BUY_LAMPORTS) tradedCounted.add(fill.mint);
        const h = held.get(fill.mint);
        if (h === undefined) {
          held.set(fill.mint, { entrySlot: slot, peak: 0, adds: 0, lastAddSlot: slot });
        } else {
          h.adds += 1;
          h.lastAddSlot = slot;
        }
      }
    }
    // Drop held bookkeeping for positions that are gone (sold / completed).
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // Fold this batch's events into per-mint tracking.
    const touched = new Set<string>();
    for (const e of batch.events) {
      let st = mints.get(e.mint);
      if (st === undefined) {
        if (tombstones.has(e.mint)) continue;
        st = freshMint();
        mints.set(e.mint, st);
      }
      if (e.event === 'CreateEvent') {
        if (st.createSlot === null) st.createSlot = e.slot;
      } else if (e.event === 'CompleteEvent') {
        st.complete = true;
      } else {
        const p = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
        if (p > 0) {
          if (st.firstPrice === null) st.firstPrice = p;
          st.price = p;
          if (p > st.peak) st.peak = p;
        }
        st.realSol = Number(e.real_quote_reserves) / SOL;
        const volSol = Number(e.quote_amount) / SOL;
        if (e.is_buy) {
          st.buyers.add(e.user);
          st.buyVolSol += volSol;
        } else {
          st.sellVolSol += volSol;
        }
        st.lastTradeSlot = slot;
        st.recent.push({ slot, isBuy: e.is_buy, volSol });
        while (st.recent.length > 0 && st.recent[0]!.slot <= slot - 300) st.recent.shift();
        touched.add(e.mint);
      }
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // Equity guardrail: shrink stakes well before the 50% drawdown limit.
    let equitySol = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const st = mints.get(mint);
      const mark = st !== undefined && st.price > 0 ? st.price : Number(pos.cost_lamports) / Number(pos.token_amount);
      equitySol += (Number(pos.token_amount) * mark) / SOL;
    }
    const capitalSol = Number(state.hello.capital.lamports) / SOL;
    const equityRatio = capitalSol > 0 ? equitySol / capitalSol : 1;
    const stakeScale = equityRatio < 0.85 ? 0.25 : equityRatio < 0.92 ? 0.5 : 1;

    // ---- exits first -------------------------------------------------------
    for (const [mint, pos] of state.positions) {
      if (pendingSell.has(mint) || orders.length >= maxOrders) continue;
      const st = mints.get(mint);
      if (st === undefined || st.price <= 0 || st.complete) continue;
      const entryPrice = Number(pos.cost_lamports) / Number(pos.token_amount);
      if (!(entryPrice > 0)) continue;
      const h = held.get(mint) ?? { entrySlot: slot, peak: st.price, adds: 0, lastAddSlot: slot };
      held.set(mint, h);
      if (st.price > h.peak) h.peak = st.price;
      const gain = st.price / entryPrice - 1;
      const age = slot - h.entrySlot;
      let sell = false;
      if (gain <= -STOP) sell = true;
      else if (gain >= TAKE) sell = true;
      else if (h.peak / entryPrice - 1 >= TRAIL_ACTIVATE && st.price <= h.peak * (1 - TRAIL)) sell = true;
      else if (age >= TIME_STOP_SLOTS && gain < TIME_MIN_GAIN) sell = true;
      else if (age >= FLOW_MIN_AGE && st.price < h.peak * 0.92) {
        // Absorption failure: recent sells overwhelm buys while price slips.
        let bv = 0;
        let sv = 0;
        for (const r of st.recent) {
          if (r.slot <= slot - FLOW_WINDOW) continue;
          if (r.isBuy) bv += r.volSol;
          else sv += r.volSol;
        }
        if (sv > bv * 1.5 && sv > 0.3) sell = true;
      }
      if (sell) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }

    // ---- entries / pyramiding ----------------------------------------------
    const elapsed = slot - (firstBatchSlot ?? slot);
    const paceTarget = Math.min(PACE_CAP, 4 + Math.floor(elapsed / PACE_DIVISOR));
    let counted = tradedCounted.size;
    for (const mint of pendingBuy) if (!tradedCounted.has(mint)) counted += 1;
    const breadthNeeded = counted < paceTarget;

    interface Candidate {
      tier: number; // 2 pyramid, 1 strong, 0 weak
      mult: number;
      mint: string;
      amountSol: number;
    }
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      const st = mints.get(mint);
      if (st === undefined || st.complete || st.firstPrice === null || st.price <= 0) continue;
      const createSlot = st.createSlot ?? st.lastTradeSlot;
      const age = slot - createSlot;
      if (age > MAX_AGE_SLOTS) continue;
      const mult = st.price / st.firstPrice;
      const sellShare = st.sellVolSol / (st.buyVolSol + st.sellVolSol + 1e-9);
      const ddFromPeak = st.peak > 0 ? 1 - st.price / st.peak : 0;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      if (capSol <= 0) continue;

      const pos = state.positions.get(mint);
      if (pos !== undefined) {
        const h = held.get(mint);
        const entryPrice = Number(pos.cost_lamports) / Number(pos.token_amount);
        const costSol = Number(pos.cost_lamports) / SOL;
        if (
          h !== undefined &&
          h.adds < MAX_ADDS &&
          slot - h.lastAddSlot >= ADD_GAP_SLOTS &&
          entryPrice > 0 &&
          st.price >= entryPrice * (1 + ADD_GAIN) &&
          costSol < MAX_COST_SOL &&
          !pendingBuy.has(mint) &&
          !pendingSell.has(mint)
        ) {
          candidates.push({
            tier: 2,
            mult,
            mint,
            amountSol: Math.min(capSol, STRONG_STAKE_SOL * stakeScale, MAX_COST_SOL - costSol),
          });
        }
        continue;
      }
      if (attempted.has(mint) || pendingBuy.has(mint)) continue;
      const strong =
        st.realSol >= STRONG_MIN_REAL_SOL &&
        st.realSol <= STRONG_MAX_REAL_SOL &&
        mult >= STRONG_MIN_MULT &&
        st.buyers.size >= STRONG_MIN_BUYERS &&
        sellShare <= STRONG_MAX_SELL_SHARE &&
        ddFromPeak <= STRONG_MAX_DD_FROM_PEAK;
      if (strong) {
        candidates.push({ tier: 1, mult, mint, amountSol: Math.min(capSol, STRONG_STAKE_SOL * stakeScale) });
      } else if (
        breadthNeeded &&
        st.realSol >= WEAK_MIN_REAL_SOL &&
        mult >= WEAK_MIN_MULT &&
        st.buyers.size >= WEAK_MIN_BUYERS &&
        sellShare <= WEAK_MAX_SELL_SHARE &&
        ddFromPeak <= WEAK_MAX_DD_FROM_PEAK
      ) {
        candidates.push({ tier: 0, mult, mint, amountSol: Math.min(capSol, WEAK_STAKE_SOL) });
      }
    }
    candidates.sort((a, b) => b.tier - a.tier || b.mult - a.mult || (a.mint < b.mint ? -1 : 1));

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    for (const c of candidates) {
      if (orders.length >= maxOrders) break;
      const isNew = !state.positions.has(c.mint);
      if (isNew && slotsFree <= 0) continue;
      const amount = BigInt(Math.floor(c.amountSol * SOL));
      if (amount < MIN_BUY_LAMPORTS) continue;
      if (freeCash < amount + txFee) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      attempted.add(c.mint);
      freeCash -= amount + txFee;
      if (isNew) slotsFree -= 1;
    }

    // Prune stale mint tracking (keep a tombstone so it cannot look new again).
    if (slot % 1000 < 1) {
      for (const [mint, st] of mints) {
        if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const createSlot = st.createSlot ?? st.lastTradeSlot;
        if (slot - createSlot > 5000 && slot - st.lastTradeSlot > 2000) {
          mints.delete(mint);
          tombstones.add(mint);
        }
      }
    }

    return orders;
  },
});
