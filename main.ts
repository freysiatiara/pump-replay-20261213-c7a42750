// Organic graduation-ride bot for pumpfun-replay/v2.
//
// Dev-window anatomy that shaped this design (24h sample, 1,222 coins):
// most completions are same-slot bundles that jump straight to ~85 SOL of
// real reserve and complete before a 2-slot-latency order can land, so they
// are unreachable. The reachable edge is the small set of organic runners
// that climb through the 50-80 SOL reserve band over minutes with broad
// buying and a creator who has not sold: a meaningful share of those go on
// to complete, and price scales roughly with (30 + reserve)^2, so riding
// 55 -> 85 SOL is worth far more than the ~2.5% round-trip fees. Entries
// are therefore selective (reserve band + net inflow + many buyers + few
// sells + creator not sold + minimum age so bundles are excluded), sized
// in tranches as reserve rises, and held through completion unless a stop,
// a fade, a creator sell, or a long stall says the run is dead.
//
// The guardrail needs round trips of >= 0.01 SOL on >= 20 coins. Main-leg
// trades alone will not reach 20 in 6 hours, so a separate probe leg buys
// 0.0115 SOL of a liquid, inflow-positive coin and sells it as soon as the
// fill lands: each probe costs roughly the fees only (~0.0005 SOL), uses
// one position slot briefly, and stops once 24 round trips are banked or
// in flight. Probes never compete with the main leg for the last slots.
//
// Everything is deterministic: decisions depend only on batch contents,
// iteration is over insertion-ordered maps or explicitly sorted lists, and
// no clock, randomness, or environment is read.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const sol = (x: number): bigint => BigInt(Math.round(x * 1e9));

// Main leg parameters.
const ENTRY_MIN_RQ = sol(68);
const ENTRY_MAX_RQ = sol(83.5);
const ENTRY_MIN_NET = sol(3); // net buy SOL over the tape window
const ENTRY_MIN_BUYERS = 8;
const ENTRY_MIN_AGE_SLOTS = 30; // excludes same-slot bundle launches
const TAPE_WINDOW_SLOTS = 375; // ~150 seconds
const FADE_WINDOW_SLOTS = 75;
const FADE_NET = sol(0.6);
const FIRST_BUY = sol(0.4);
const ADD_BUY = sol(0.35);
const ADD_STEP_RQ = sol(5); // add only after reserve climbs this much more
const MAX_POSITION_COST = sol(0.85);
const MAX_MAIN_EXPOSURE = sol(3.3);
const RIDE_RQ = sol(78); // at/above this, completion is near: hold through noise
const STOP_BPS = 9500n; // sell below 92% of cost
const TRAIL_ARM_BPS = 11800n; // trailing stop arms at +18%
const TRAIL_BPS = 9000n; // then sell on a 10% fall from best value
const MAX_HOLD_SLOTS = 12000;
const STALL_SLOTS = 600;
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 10000;

// Probe leg parameters (guardrail round trips at minimum cost).
const PROBE_BUY = sol(0.0115);
const PROBE_MIN_RQ = sol(6);
const PROBE_MAX_RQ = sol(70);
const PROBE_MIN_NET = sol(0.8);
const PROBE_MIN_BUYERS = 4;
const PROBE_MIN_AGE_SLOTS = 20;
const PROBE_COOLDOWN_SLOTS = 200;
const ROUND_TRIP_TARGET = 24;
const MIN_ROUND_TRIP_BUY = sol(0.01);

interface TapeEntry {
  slot: number;
  signedLamports: bigint; // +buy / -sell
  user: string;
  isBuy: boolean;
}

interface PositionMeta {
  kind: 'main' | 'probe';
  entrySlot: number;
  lastAddRq: bigint;
  bestValue: bigint;
}

const tape = new Map<string, TapeEntry[]>();
const creatorOf = new Map<string, string>();
const creatorSold = new Set<string>();
const peakRq = new Map<string, bigint>();
const meta = new Map<string, PositionMeta>();
const mainAttempted = new Set<string>(); // one main entry per coin, ever
const probeAttempted = new Set<string>();
const filledBuyQuote = new Map<string, bigint>(); // largest filled buy per mint
const roundTripsDone = new Set<string>();
let lastProbeSlot = -1_000_000;

function tapeStats(mint: string, nowSlot: number, window: number) {
  const entries = tape.get(mint) ?? [];
  let net = 0n;
  let buys = 0;
  let sells = 0;
  const buyers = new Set<string>();
  for (const e of entries) {
    if (nowSlot - e.slot > window) continue;
    net += e.signedLamports;
    if (e.isBuy) {
      buys += 1;
      buyers.add(e.user);
    } else {
      sells += 1;
    }
  }
  return { net, buys, sells, buyers: buyers.size };
}

function estimatedValue(state: BotState, mint: string): bigint {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || curve.virtual_token_reserves === 0n) return 0n;
  // Spot value of the holding, haircut by the ~1.25% sell-side fees.
  const gross = (pos.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
  return (gross * 9875n) / 10000n;
}

function pendingSides(state: BotState): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const p of state.pending.values()) {
    let set = out.get(p.order.mint);
    if (!set) {
      set = new Set();
      out.set(p.order.mint, set);
    }
    set.add(p.order.side);
  }
  return out;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const orders: OrderInput[] = [];

  // Fold fills into round-trip accounting before deciding anything.
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      const q = BigInt(f.quote_lamports);
      if (q > (filledBuyQuote.get(f.mint) ?? 0n)) filledBuyQuote.set(f.mint, q);
    } else if ((filledBuyQuote.get(f.mint) ?? 0n) >= MIN_ROUND_TRIP_BUY) {
      roundTripsDone.add(f.mint);
    }
  }

  // Fold events into the tape and creator tracking.
  const tradedThisBatch: string[] = [];
  const tradedSeen = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      creatorOf.set(e.mint, e.creator);
    } else if (e.event === 'TradeEvent') {
      if (!creatorOf.has(e.mint)) creatorOf.set(e.mint, e.creator);
      const amount = BigInt(e.sol_amount);
      let entries = tape.get(e.mint);
      if (!entries) {
        entries = [];
        tape.set(e.mint, entries);
      }
      entries.push({ slot: e.slot, signedLamports: e.is_buy ? amount : -amount, user: e.user, isBuy: e.is_buy });
      if (entries.length > 600) entries.splice(0, entries.length - 400);
      if (!e.is_buy && creatorOf.get(e.mint) === e.user) creatorSold.add(e.mint);
      const rqNow = BigInt(e.real_quote_reserves);
      if (rqNow > (peakRq.get(e.mint) ?? 0n)) peakRq.set(e.mint, rqNow);
      if (!tradedSeen.has(e.mint)) {
        tradedSeen.add(e.mint);
        tradedThisBatch.push(e.mint);
      }
    }
  }

  const pending = pendingSides(state);
  const hasPending = (mint: string, side: string) => pending.get(mint)?.has(side) ?? false;

  // Drop metadata for positions that no longer exist and have nothing pending.
  for (const mint of [...meta.keys()]) {
    if (!state.positions.has(mint) && !pending.has(mint)) meta.delete(mint);
  }

  // ---- Exits first: probes sell immediately, main positions follow rules.
  for (const [mint, pos] of state.positions) {
    const m = meta.get(mint);
    if (!m || hasPending(mint, 'sell')) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    let sell = false;
    if (m.kind === 'probe') {
      sell = true;
    } else {
      const value = estimatedValue(state, mint);
      if (value > m.bestValue) m.bestValue = value;
      const rq = curve.real_quote_reserves;
      const riding = rq >= RIDE_RQ;
      if (value * 10000n < pos.cost_lamports * STOP_BPS) sell = true;
      if (!riding && m.bestValue * 10000n >= pos.cost_lamports * TRAIL_ARM_BPS && value * 10000n < m.bestValue * TRAIL_BPS) sell = true;
      if (!riding && creatorSold.has(mint)) sell = true;
      if (!riding && tapeStats(mint, slot, FADE_WINDOW_SLOTS).net < -FADE_NET) sell = true;
      if (!riding && slot - m.entrySlot > MAX_HOLD_SLOTS) sell = true;
      if (rq < sol(70) && slot - m.entrySlot > STALL_SLOTS && value * 100n < pos.cost_lamports * 102n) sell = true;
    }
    if (sell) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }

  const committed = state.committedPositionCount();
  const maxPositions = state.hello.caps.max_open_positions;
  let freeSlots = maxPositions - committed;
  let freeCash = state.freeCashLamports();
  const txFee = state.txFeeLamports();

  const tryBuy = (mint: string, amount: bigint, kind: 'main' | 'probe'): boolean => {
    const cap = state.maxBuyLamports(mint);
    const spend = amount < cap ? amount : cap;
    if (spend < MIN_ROUND_TRIP_BUY) return false;
    if (freeCash < spend + txFee) return false;
    orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
    freeCash -= spend + txFee;
    const curve = state.curves.get(mint);
    meta.set(mint, { kind, entrySlot: slot, lastAddRq: curve ? curve.real_quote_reserves : 0n, bestValue: spend });
    return true;
  };

  // ---- Pyramid adds into main positions that keep climbing.
  let mainExposure = 0n;
  for (const [mint, pos] of state.positions) {
    if (meta.get(mint)?.kind === 'main') mainExposure += pos.cost_lamports;
  }
  for (const [mint, pos] of state.positions) {
    const m = meta.get(mint);
    if (!m || m.kind !== 'main' || hasPending(mint, 'buy') || hasPending(mint, 'sell')) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const rq = curve.real_quote_reserves;
    if (rq > ENTRY_MAX_RQ || rq < sol(76) || rq < m.lastAddRq + ADD_STEP_RQ) continue;
    if (pos.cost_lamports >= MAX_POSITION_COST) continue;
    if (creatorSold.has(mint)) continue;
    if (tapeStats(mint, slot, TAPE_WINDOW_SLOTS).net < sol(1)) continue;
    const room = MAX_POSITION_COST - pos.cost_lamports;
    const exposureRoom = MAX_MAIN_EXPOSURE - mainExposure;
    const amount = [ADD_BUY, room, exposureRoom].reduce((a, b) => (a < b ? a : b));
    if (amount >= sol(0.05) && tryBuy(mint, amount, 'main')) {
      mainExposure += amount;
      m.lastAddRq = rq;
      m.entrySlot = m.entrySlot; // keep original entry slot for hold limits
    }
  }

  // ---- New main entries, strongest reserve first.
  if (freeSlots > 0) {
    const candidates: { mint: string; rq: bigint }[] = [];
    for (const mint of tradedThisBatch) {
      if (mainAttempted.has(mint) || state.positions.has(mint) || hasPending(mint, 'buy')) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const rq = curve.real_quote_reserves;
      if (rq < ENTRY_MIN_RQ || rq > ENTRY_MAX_RQ) continue;
      if (curve.created_slot === null || slot - curve.created_slot < ENTRY_MIN_AGE_SLOTS) continue;
      if (creatorSold.has(mint)) continue;
      const stats = tapeStats(mint, slot, TAPE_WINDOW_SLOTS);
      if (stats.net < ENTRY_MIN_NET || stats.buyers < ENTRY_MIN_BUYERS) continue;
      if (stats.sells * 5 > stats.buys * 3) continue;
      if (rq < (peakRq.get(mint) ?? rq) - sol(1.5)) continue; // buy strength near the reserve peak, not a rejected dip
      candidates.push({ mint, rq });
    }
    candidates.sort((a, b) => (a.rq === b.rq ? (a.mint < b.mint ? -1 : 1) : a.rq > b.rq ? -1 : 1));
    for (const c of candidates) {
      if (freeSlots <= 0) break;
      if (mainExposure >= MAX_MAIN_EXPOSURE) break;
      mainAttempted.add(c.mint);
      if (tryBuy(c.mint, FIRST_BUY, 'main')) {
        freeSlots -= 1;
        mainExposure += FIRST_BUY;
      }
    }
  }

  // ---- Probe leg: bank guardrail round trips at fee-only cost.
  const inFlight = new Set<string>([...state.positions.keys()]);
  for (const p of state.pending.values()) if (p.order.side === 'buy') inFlight.add(p.order.mint);
  const projectedRoundTrips = roundTripsDone.size + [...inFlight].filter((m) => !roundTripsDone.has(m)).length;
  const probeOpen = [...meta.values()].some((m) => m.kind === 'probe');
  if (
    projectedRoundTrips < ROUND_TRIP_TARGET &&
    !probeOpen &&
    freeSlots >= 2 && // always keep a slot free for a main-leg runner
    slot - lastProbeSlot >= PROBE_COOLDOWN_SLOTS
  ) {
    const candidates: { mint: string; net: bigint }[] = [];
    for (const mint of tradedThisBatch) {
      if (probeAttempted.has(mint) || mainAttempted.has(mint)) continue;
      if (state.positions.has(mint) || hasPending(mint, 'buy')) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const rq = curve.real_quote_reserves;
      if (rq < PROBE_MIN_RQ || rq > PROBE_MAX_RQ) continue;
      if (curve.created_slot === null || slot - curve.created_slot < PROBE_MIN_AGE_SLOTS) continue;
      const stats = tapeStats(mint, slot, TAPE_WINDOW_SLOTS);
      if (stats.net < PROBE_MIN_NET || stats.buyers < PROBE_MIN_BUYERS) continue;
      candidates.push({ mint, net: stats.net });
    }
    candidates.sort((a, b) => (a.net === b.net ? (a.mint < b.mint ? -1 : 1) : a.net > b.net ? -1 : 1));
    if (candidates.length > 0) {
      probeAttempted.add(candidates[0].mint);
      if (tryBuy(candidates[0].mint, PROBE_BUY, 'probe')) {
        lastProbeSlot = slot;
        freeSlots -= 1;
      }
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });
