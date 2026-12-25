// Breadth With a Tripwire — pump.fun bonding-curve replay strategy.
//
// Thesis: on a sampled 24h window most fresh curves die, curve fees are ~1.25% a side and the
// per-order cap is 1% of real SOL reserve, so edge (if any) comes from entering only coins where
// MANY distinct wallets are still net-buying after the first burst, sizing at the cap, and leaving
// fast when that breadth turns into distribution. A second, tiny tier exists only to keep pace
// with the >=20-coin round-trip guardrail; it is not expected to make money on its own.
//
// Tier 1 (conviction): age 180-10000 slots, >=15 unique buyers, >=20 buys, sell SOL <=28% of buy
// SOL, real reserve 2.5-45 SOL, price lift 1.25-3.2x first sight, decayed net flow (half-life
// 300 slots) >=0.7 SOL with short flow (half-life 80) still positive, no single buyer >50% of buy
// SOL, creator has not sold >15% of buy SOL. Stake 0.30-0.40 SOL by flow, always capped by
// state.maxBuyLamports (1% of real reserve), skipped below 0.02 SOL.
// Tier 2 (pace probes, 0.021 SOL): only when decided entries lag the pace target (20 by 120k
// slots, then +1 per 14k, cap 36) by >=2; wider net, best score first, one per batch with a
// cooldown. Probes clear the 0.01 SOL round-trip bar with room for fees.
// Exits (both tiers, vs decision-time price): take profit 1.50x; sell half once at 2.20x and trail
// the rest; stop 0.82x; trail armed at 1.25x peak, exit at 0.86 of peak; distribution exit when
// short flow <=-0.30 SOL and multiple <=1.08; creator-dump tripwire (creator sells >=0.20 SOL
// after entry while multiple <1.30); max hold 1200 slots (800 probes); real reserve <0.8 SOL;
// stale coin (no trade 600 slots, multiple <1.05).
// Fill reconciliation: a rejected/failed sell clears sellSent so the same exit rules retry next
// batch instead of stranding the position in one of 5 slots; a rejected/failed buy un-counts the
// pace entry (the mint stays burned: one attempt per coin, ever). Free cash reserves same-batch
// sell tx fees. Deterministic: no clock, no randomness, sorted candidates with mint tie-break.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const T1 = {
  minAge: 180, maxAge: 10_000, minBuyers: 15, minBuys: 20, maxSellRatio: 0.28,
  minReserve: 2.5, maxReserve: 45, minLift: 1.25, maxLift: 3.2,
  minFlow: 0.7, maxWhale: 0.5, maxCreatorSellRatio: 0.15,
};
const PROBE = {
  minAge: 120, maxAge: 14_000, minBuyers: 9, minBuys: 12, maxSellRatio: 0.4,
  minReserve: 1.5, maxReserve: 60, minLift: 1.1, maxLift: 4.0,
  minFlow: 0.25, maxWhale: 0.6, maxCreatorSellRatio: 0.3, stake: 0.021,
};
const EXIT = {
  takeProfit: 1.5, partialAt: 2.2, stop: 0.82, trailArm: 1.25, trailGiveback: 0.86,
  distribFlow: -0.3, distribMult: 1.08, creatorDumpSol: 0.2, creatorDumpMult: 1.3,
  maxHold: 1200, probeMaxHold: 800, minReserve: 0.8, staleSlots: 600, staleMult: 1.05,
};
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 2500;
const MAX_BUYS_PER_BATCH = 2;

interface Stats {
  firstSlot: number;
  firstPrice: number;
  creator: string;
  buyers: Set<string>;
  buyerSol: Map<string, number>;
  buys: number;
  buySol: number;
  sellSol: number;
  creatorSellSol: number;
  flow: number;
  flowSlot: number;
  shortFlow: number;
  lastTradeSlot: number;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  peakMult: number;
  tier: 1 | 2;
  sellSent: boolean;
  partialSent: boolean;
  partialDone: boolean;
  creatorSellAtEntry: number;
  decided: boolean; // buy order sent, fill not yet seen
}

const stats = new Map<string, Stats>();
const held = new Map<string, Held>();
const touched = new Set<string>(); // one attempt per mint, ever
let firstBatchSlot = -1;
let entriesDecided = 0;
let lastProbeSlot = -1_000_000;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function decayed(value: number, fromSlot: number, toSlot: number, halfLife: number): number {
  if (toSlot <= fromSlot) return value;
  return value * Math.pow(0.5, (toSlot - fromSlot) / halfLife);
}

function paceTarget(elapsed: number): number {
  if (elapsed <= 120_000) return Math.floor(elapsed / 6_000);
  return Math.min(36, 20 + Math.floor((elapsed - 120_000) / 14_000));
}

function scoreOf(s: Stats, slot: number): number {
  const flow = decayed(s.flow, s.flowSlot, slot, 300);
  const short = decayed(s.shortFlow, s.flowSlot, slot, 80);
  return flow + 0.5 * short + 0.04 * s.buyers.size + 0.01 * s.buys;
}

function passes(s: Stats, slot: number, reserveSol: number, lift: number, g: typeof T1): boolean {
  const age = slot - s.firstSlot;
  if (age < g.minAge || age > g.maxAge) return false;
  if (s.buyers.size < g.minBuyers || s.buys < g.minBuys) return false;
  if (s.buySol <= 0 || s.sellSol > g.maxSellRatio * s.buySol) return false;
  if (reserveSol < g.minReserve || reserveSol > g.maxReserve) return false;
  if (lift < g.minLift || lift > g.maxLift) return false;
  if (decayed(s.flow, s.flowSlot, slot, 300) < g.minFlow) return false;
  if (decayed(s.shortFlow, s.flowSlot, slot, 80) <= 0) return false;
  let whale = 0;
  for (const v of s.buyerSol.values()) if (v > whale) whale = v;
  if (whale > g.maxWhale * s.buySol) return false;
  if (s.creatorSellSol > g.maxCreatorSellRatio * s.buySol) return false;
  return true;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstBatchSlot < 0) firstBatchSlot = slot;
    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();

    // --- reconcile fills: failed sells retry, failed buys un-count pace ---
    for (const f of batch.fills) {
      const h = held.get(f.mint);
      if (f.status !== 'filled') {
        if (f.side === 'sell' && h) {
          h.sellSent = false;
          h.partialSent = false;
        } else if (f.side === 'buy') {
          entriesDecided = Math.max(0, entriesDecided - 1);
          if (h && h.decided) held.delete(f.mint);
        }
        continue;
      }
      if (f.side === 'buy' && h) h.decided = false;
      if (f.side === 'sell' && h) {
        if (h.partialSent && !h.partialDone) {
          h.partialDone = true;
          h.partialSent = false;
          h.sellSent = false;
        } else {
          held.delete(f.mint);
        }
      }
    }

    // --- ingest events into per-mint stats ---
    const tradedNow: string[] = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!stats.has(e.mint)) {
          stats.set(e.mint, {
            firstSlot: e.slot,
            firstPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
            creator: e.creator,
            buyers: new Set(), buyerSol: new Map(), buys: 0, buySol: 0, sellSol: 0,
            creatorSellSol: 0, flow: 0, flowSlot: e.slot, shortFlow: 0, lastTradeSlot: e.slot,
          });
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let s = stats.get(e.mint);
      if (!s) {
        s = {
          firstSlot: e.slot,
          firstPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          creator: e.creator,
          buyers: new Set(), buyerSol: new Map(), buys: 0, buySol: 0, sellSol: 0,
          creatorSellSol: 0, flow: 0, flowSlot: e.slot, shortFlow: 0, lastTradeSlot: e.slot,
        };
        stats.set(e.mint, s);
      }
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      s.flow = decayed(s.flow, s.flowSlot, e.slot, 300);
      s.shortFlow = decayed(s.shortFlow, s.flowSlot, e.slot, 80);
      s.flowSlot = e.slot;
      s.lastTradeSlot = e.slot;
      if (e.is_buy) {
        s.buys += 1;
        s.buySol += sol;
        s.buyers.add(e.user);
        s.buyerSol.set(e.user, (s.buyerSol.get(e.user) ?? 0) + sol);
        s.flow += sol;
        s.shortFlow += sol;
      } else {
        s.sellSol += sol;
        s.flow -= sol;
        s.shortFlow -= sol;
        if (e.user === s.creator) s.creatorSellSol += sol;
      }
      tradedNow.push(e.mint);
    }

    // --- prune dead stats so a 24h window stays bounded ---
    if (stats.size > 30_000) {
      for (const [mint, s] of stats) {
        if (stats.size <= 20_000) break;
        if (!held.has(mint) && slot - s.lastTradeSlot > 20_000) stats.delete(mint);
      }
    }

    // --- exits first: they free slots and cash for entries ---
    let sellFeesReserved = 0n;
    for (const [mint, h] of held) {
      if (h.decided || h.sellSent) continue;
      const pos = state.positions.get(mint);
      if (!pos || pos.token_amount <= 0n) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || h.entryPrice <= 0) continue;
      const mult = price / h.entryPrice;
      if (mult > h.peakMult) h.peakMult = mult;
      const s = stats.get(mint);
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      const shortFlow = s ? decayed(s.shortFlow, s.flowSlot, slot, 80) : 0;
      const creatorDumped = s !== undefined &&
        s.creatorSellSol - h.creatorSellAtEntry >= EXIT.creatorDumpSol && mult < EXIT.creatorDumpMult;
      const maxHold = h.tier === 2 ? EXIT.probeMaxHold : EXIT.maxHold;
      const stale = s !== undefined && slot - s.lastTradeSlot >= EXIT.staleSlots && mult < EXIT.staleMult;
      const exitAll =
        mult >= EXIT.takeProfit ||
        mult <= EXIT.stop ||
        (h.peakMult >= EXIT.trailArm && mult <= h.peakMult * EXIT.trailGiveback) ||
        (shortFlow <= EXIT.distribFlow && mult <= EXIT.distribMult) ||
        creatorDumped ||
        slot - h.entrySlot >= maxHold ||
        reserveSol < EXIT.minReserve ||
        stale;
      if (exitAll) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        h.sellSent = true;
        sellFeesReserved += tx;
      } else if (!h.partialDone && mult >= EXIT.partialAt) {
        const half = pos.token_amount / 2n;
        if (half > 0n) {
          orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: SELL_SLIPPAGE_BPS });
          h.partialSent = true;
          h.sellSent = true;
          sellFeesReserved += tx;
        }
      }
    }

    // --- entries: only mints that traded this batch, best score first ---
    const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
      const seen = new Set<string>();
      const candidates: { mint: string; s: Stats; price: number; reserveSol: number; lift: number; score: number }[] = [];
      for (const mint of tradedNow) {
        if (seen.has(mint) || touched.has(mint) || held.has(mint)) continue;
        seen.add(mint);
        const s = stats.get(mint);
        const curve = state.curves.get(mint);
        if (!s || !curve || curve.complete || s.firstPrice <= 0) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0) continue;
        candidates.push({
          mint, s, price,
          reserveSol: Number(curve.real_quote_reserves) / SOL,
          lift: price / s.firstPrice,
          score: scoreOf(s, slot),
        });
      }
      candidates.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : 1));

      let free = state.freeCashLamports() - sellFeesReserved;
      let buys = 0;
      const lag = paceTarget(slot - firstBatchSlot) - entriesDecided;
      const probeAllowed = lag >= 2 && slot - lastProbeSlot >= (lag >= 6 ? 150 : 400);
      let probeUsed = false;

      for (const c of candidates) {
        if (buys >= MAX_BUYS_PER_BATCH || buys >= slotsFree) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const cap = state.maxBuyLamports(c.mint);
        if (cap <= 0n) continue;
        let tier: 1 | 2;
        let wanted: bigint;
        if (passes(c.s, slot, c.reserveSol, c.lift, T1)) {
          tier = 1;
          const flow = decayed(c.s.flow, c.s.flowSlot, slot, 300);
          const stakeSol = 0.3 + 0.1 * Math.min(1, flow / 3);
          wanted = BigInt(Math.floor(stakeSol * SOL));
        } else if (probeAllowed && !probeUsed && passes(c.s, slot, c.reserveSol, c.lift, PROBE)) {
          tier = 2;
          wanted = BigInt(Math.floor(PROBE.stake * SOL));
        } else {
          continue;
        }
        const amount = wanted < cap ? wanted : cap;
        const minAmount = tier === 1 ? 20_000_000n : 15_000_000n;
        if (amount < minAmount) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        touched.add(c.mint);
        held.set(c.mint, {
          entrySlot: slot, entryPrice: c.price, peakMult: 1, tier,
          sellSent: false, partialSent: false, partialDone: false,
          creatorSellAtEntry: c.s.creatorSellSol, decided: true,
        });
        entriesDecided += 1;
        if (tier === 2) { probeUsed = true; lastProbeSlot = slot; }
        free -= amount + tx;
        buys += 1;
      }
    }

    return orders;
  },
});
