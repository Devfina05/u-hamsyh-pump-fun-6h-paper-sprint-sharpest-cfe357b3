// Pump.fun 6h paper sprint bot (agent-fun/replay/v2). Paper only.
//
// Idea, in one paragraph: most fresh pump.fun coins die, and chasing a vertical
// candle after a 2-slot latency just pays the 125 bps curve fee twice. So this
// bot only buys coins that already proved demand (several distinct buyers, buy
// volume dominating sell volume, real SOL reserve big enough that the 1%-of-
// reserve order cap still allows a meaningful ticket), preferably on a dip
// below the recent peak while the broader trend is still up. Positions are
// small, capped, and exited mechanically: stop-loss, take-profit, trailing
// stop, flow-fade (sellers taking over), creator dump, and a time stop.
// Early on it trades a little more freely so the 20-distinct-mint round-trip
// guardrail is banked well inside a 6h window; once the guardrail is safely
// met it turns selective and only takes the strongest setups. Everything is
// deterministic: no clock, no environment, no randomness beyond the hello
// seed (which this strategy does not even need).
//
// The hello message is authoritative for fees/caps: fee bps, tx fee and caps
// are all read from state.hello, never hard-coded from the kit yaml.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- tunables (slots are ~0.4s, so 150 slots ~ 1 minute) ----
const P = {
  minRealReserveSol: 2.5, // below this the 1% cap makes tickets dust
  maxRealReserveSol: 78, // near completion (~85) the curve life is ending
  minAgeSlots: 15,
  maxAgeSlots: 60_000, // ~6.6h: still allow older coins that revive
  entryBuyers300: 8, // distinct buyers in the last ~2 minutes
  entryBuySellRatio: 3.0, // buy SOL / sell SOL over the last ~2 minutes
  entryNetInflowSol: 1.4, // net buy SOL over the last ~2 minutes
  minTrendUp: 1.4, // price vs ~10 minutes ago (or vs first seen)
  maxTrendUp: 6, // already up 9x in 10 min: too late, do not chase
  dipMin: 0.65, // price / recent peak: at least a small pullback ...
  dipMax: 0.97, // ... but not a collapse
  baseTicketSol: 0.09,
  guardrailTicketSol: 0.03,
  strongTicketSol: 0.18,
  maxPositionCostSol: 0.3,
  stopLoss: -0.10, // mark-to-market vs cost, fees included
  takeProfit: 0.24,
  trailArm: 0.18, // trailing stop arms after +18% peak gain
  trailGiveBack: 0.13, // exit if value falls 13% below its peak value
  timeStopSlots: 2_800, // ~30 min without progress: leave
  hardTimeStopSlots: 11_000, // ~73 min: leave regardless
  cooldownSlots: 3_000, // no re-entry on the same mint for ~20 min
  maxEntriesPerMint: 2,
  buySlippageBps: 300, // a rejected buy costs nothing; do not chase spikes
  sellSlippageBps: 1_500, // exits should fill even into a falling curve
  guardrailTarget: 24, // distinct round trips to bank (guardrail is 20)
};

interface TradeMark {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface MintInfo {
  mint: string;
  createdSlot: number | null;
  creator: string | null;
  firstPrice: number;
  peakPrice: number;
  peakSlot: number;
  lastPrice: number;
  lastSlot: number;
  trades: TradeMark[];
  prices: { slot: number; price: number }[];
  entries: number;
  cooldownUntil: number;
  creatorSoldSol: number;
  lastBigSellSlot: number;
}

interface PositionMeta {
  entrySlot: number;
  peakRatio: number; // best mark value / cost seen
  adds: number;
  entryRealReserve: number;
  ticketSol: number;
}

const mints = new Map<string, MintInfo>();
const meta = new Map<string, PositionMeta>();
const boughtFilled = new Set<string>(); // mints with a filled buy >= 0.01 SOL
const roundTripped = new Set<string>(); // boughtFilled mints later sold (any sell fill)
let firstSlot = -1;
let batchesSeen = 0;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function infoFor(mint: string, slot: number): MintInfo {
  let info = mints.get(mint);
  if (!info) {
    info = {
      mint,
      createdSlot: null,
      creator: null,
      firstPrice: 0,
      peakPrice: 0,
      peakSlot: slot,
      lastPrice: 0,
      lastSlot: slot,
      trades: [],
      prices: [],
      entries: 0,
      cooldownUntil: 0,
      creatorSoldSol: 0,
      lastBigSellSlot: -1_000_000,
    };
    mints.set(mint, info);
  }
  return info;
}

function ingest(state: BotState, batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const e of batch.events) {
    touched.add(e.mint);
    const info = infoFor(e.mint, e.slot);
    info.lastSlot = e.slot;
    if (e.event === 'CreateEvent') {
      info.createdSlot = e.slot;
      info.creator = e.creator;
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p > 0) {
        info.firstPrice = p;
        info.lastPrice = p;
        info.peakPrice = p;
        info.peakSlot = e.slot;
        info.prices.push({ slot: e.slot, price: p });
      }
    } else if (e.event === 'TradeEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      if (p > 0) {
        if (info.firstPrice === 0) info.firstPrice = p;
        info.lastPrice = p;
        if (p > info.peakPrice) {
          info.peakPrice = p;
          info.peakSlot = e.slot;
        }
        info.prices.push({ slot: e.slot, price: p });
      }
      info.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
      if (!e.is_buy && sol >= 1.5) info.lastBigSellSlot = e.slot;
      if (!e.is_buy && info.creator !== null && e.user === info.creator) {
        info.creatorSoldSol += sol;
      }
      // Prune history we no longer look at (keeps memory and scans bounded).
      while (info.trades.length > 0 && info.trades[0].slot < e.slot - 6_000) info.trades.shift();
      while (info.prices.length > 0 && info.prices[0].slot < e.slot - 9_000) info.prices.shift();
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy' && Number(BigInt(f.quote_lamports)) >= 10_000_000) {
      boughtFilled.add(f.mint);
    }
    if (f.side === 'sell' && boughtFilled.has(f.mint)) roundTripped.add(f.mint);
  }
  void state;
  return touched;
}

interface Flow {
  buyers: number;
  sellers: number;
  buySol: number;
  sellSol: number;
}

function flowSince(info: MintInfo, slot: number, window: number): Flow {
  const buyers = new Set<string>();
  const sellers = new Set<string>();
  let buySol = 0;
  let sellSol = 0;
  for (let i = info.trades.length - 1; i >= 0; i--) {
    const t = info.trades[i];
    if (t.slot < slot - window) break;
    if (t.buy) {
      buyers.add(t.user);
      buySol += t.sol;
    } else {
      sellers.add(t.user);
      sellSol += t.sol;
    }
  }
  return { buyers: buyers.size, sellers: sellers.size, buySol, sellSol };
}

function priceAgo(info: MintInfo, slot: number, window: number): number {
  // Oldest retained price at or before slot-window; fall back to first price.
  let candidate = 0;
  for (const p of info.prices) {
    if (p.slot <= slot - window) candidate = p.price;
    else break;
  }
  return candidate > 0 ? candidate : info.firstPrice;
}

/** Estimated SOL received for selling `tokens` now, curve fee and tx fee out. */
function sellValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens === 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const tk = Number(tokens);
  if (vq <= 0 || vt <= 0) return 0;
  const gross = (tk * vq) / (vt + tk) / SOL;
  const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
  const txFee = Number(state.txFeeLamports()) / SOL;
  return gross * (1 - feeBps / 10_000) - txFee;
}

function pendingSides(state: BotState): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const p of state.pending.values()) {
    let s = out.get(p.order.mint);
    if (!s) {
      s = new Set();
      out.set(p.order.mint, s);
    }
    s.add(p.order.side);
  }
  return out;
}

/** How urgently we still need distinct round trips for the guardrail. */
function guardrailUrgency(slot: number): number {
  const done = roundTripped.size;
  if (done >= P.guardrailTarget) return 0;
  const elapsed = firstSlot >= 0 ? slot - firstSlot : 0;
  // Aim to bank the guardrail by ~30k slots (~3.3h) so a 6h final is safe
  // even if the second half offers nothing tradeable.
  const wanted = Math.min(P.guardrailTarget, 3 + Math.floor(elapsed / 1_400));
  const open = [...boughtFilled].filter((m) => !roundTripped.has(m)).length;
  return Math.max(0, wanted - done - open);
}

interface Candidate {
  mint: string;
  score: number;
  ticketSol: number;
}

function scoreCandidate(
  state: BotState,
  info: MintInfo,
  slot: number,
  urgency: number,
): Candidate | null {
  const curve = state.curves.get(info.mint);
  if (!curve || curve.complete) return null;
  if (info.entries >= P.maxEntriesPerMint) return null;
  if (slot < info.cooldownUntil) return null;
  const age = info.createdSlot !== null ? slot - info.createdSlot : slot - info.lastSlot;
  if (info.createdSlot !== null && (age < P.minAgeSlots || age > P.maxAgeSlots)) return null;

  const realReserve = Number(curve.real_quote_reserves) / SOL;
  if (realReserve < P.minRealReserveSol || realReserve > P.maxRealReserveSol) return null;
  if (info.lastPrice <= 0 || info.peakPrice <= 0) return null;
  if (slot - info.lastBigSellSlot < 60) return null; // someone just dumped; wait
  if (info.creatorSoldSol > 2) return null; // creator is exiting into buyers

  const flow = flowSince(info, slot, 300);
  const relax = urgency > 0 ? 0.75 : 1; // guardrail mode: slightly easier bar
  if (flow.buyers < Math.ceil(P.entryBuyers300 * relax)) return null;
  const ratio = flow.buySol / Math.max(flow.sellSol, 0.05);
  if (ratio < P.entryBuySellRatio * relax) return null;
  const net = flow.buySol - flow.sellSol;
  if (net < P.entryNetInflowSol * relax) return null;

  const trendBase = priceAgo(info, slot, 1_500);
  if (trendBase <= 0) return null;
  const trend = info.lastPrice / trendBase;
  if (trend < P.minTrendUp * (urgency > 0 ? 0.9 : 1) || trend > P.maxTrendUp) return null;

  // Dip-in-uptrend: below the recent peak, but not in freefall. If the peak
  // is old, treat the coin as basing and require the trend check to carry it.
  const dip = info.lastPrice / info.peakPrice;
  if (slot - info.peakSlot < 3_000 && (dip < P.dipMin || dip > P.dipMax)) return null;

  // Score: breadth of buyers and inflow first, dip quality second.
  let score = 0;
  score += Math.min(flow.buyers, 25) * 2;
  score += Math.min(net, 6) * 6;
  score += Math.min(ratio, 8) * 3;
  score += Math.min(trend, 4) * 4;
  if (dip >= 0.7 && dip <= 0.92) score += 10; // a real pullback, still intact
  if (realReserve >= 8 && realReserve <= 45) score += 6; // liquid but not late
  if (age < 3_000) score += 4; // young coins still have room to run

  const capSol = Number(state.maxBuyLamports(info.mint)) / SOL;
  let ticket = urgency > 0 ? P.guardrailTicketSol : P.baseTicketSol;
  if (score >= 95) ticket = P.strongTicketSol;
  else if (score >= 75) ticket = Math.max(ticket, 0.1);
  ticket = Math.min(ticket, capSol * 0.95);
  if (ticket < 0.015) return null; // must clear the 0.01 SOL round-trip floor
  return { mint: info.mint, score, ticketSol: ticket };
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    batchesSeen++;
    const touched = ingest(state, batch);
    const pending = pendingSides(state);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const urgency = guardrailUrgency(slot);

    // ---- exits first: freeing a slot matters more than a new entry ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pending.get(mint)?.has('sell')) continue;
      const info = mints.get(mint);
      const m = meta.get(mint);
      const costSol = Number(holding.cost_lamports) / SOL;
      const valueSol = sellValueSol(state, mint, holding.token_amount);
      const ratio = costSol > 0 ? valueSol / costSol : 1;
      if (m && ratio > m.peakRatio) m.peakRatio = ratio;
      const heldSlots = m ? slot - m.entrySlot : 0;
      const flow = info ? flowSince(info, slot, 300) : null;

      let exit = false;
      if (ratio - 1 <= P.stopLoss) exit = true;
      else if (ratio - 1 >= P.takeProfit) exit = true;
      else if (m && m.peakRatio - 1 >= P.trailArm && ratio < m.peakRatio * (1 - P.trailGiveBack)) exit = true;
      else if (heldSlots > P.hardTimeStopSlots) exit = true;
      else if (heldSlots > P.timeStopSlots && ratio < 1.05) exit = true;
      else if (
        heldSlots > 250 &&
        flow &&
        flow.sellers >= 4 &&
        flow.sellSol > flow.buySol * 1.6 &&
        flow.sellSol > 0.8
      ) {
        exit = true; // flow fade: sellers have taken over
      } else if (info && info.creatorSoldSol > 3 && heldSlots > 100) exit = true;
      else if (m && info) {
        const curve = state.curves.get(mint);
        const realNow = curve ? Number(curve.real_quote_reserves) / SOL : 0;
        if (m.entryRealReserve > 0 && realNow < m.entryRealReserve * 0.7 && ratio < 1.1) {
          exit = true; // reserve draining away under us
        }
      }

      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: P.sellSlippageBps,
        });
        if (info) info.cooldownUntil = slot + P.cooldownSlots;
        meta.delete(mint);
        continue;
      }

      // ---- tranche add: only into a working position with live flow ----
      if (
        m &&
        m.adds < 2 &&
        !pending.get(mint)?.has('buy') &&
        ratio >= 1.08 &&
        ratio <= 1.6 &&
        costSol < P.maxPositionCostSol &&
        flow &&
        flow.buyers >= 6 &&
        flow.buySol > flow.sellSol * 2 &&
        orders.length < maxOrders
      ) {
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        const add = Math.min(m.ticketSol * 0.7, capSol * 0.95, P.maxPositionCostSol - costSol);
        if (add >= 0.015 && Number(state.freeCashLamports()) / SOL > add + 0.01) {
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(add * SOL)),
            max_slippage_bps: P.buySlippageBps,
          });
          m.adds++;
        }
      }
    }

    // ---- entries ----
    const openCount = state.committedPositionCount();
    const slotsFree = state.hello.caps.max_open_positions - openCount;
    if (slotsFree > 0 && orders.length < maxOrders) {
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pending.has(mint)) continue;
        const info = mints.get(mint);
        if (!info) continue;
        const c = scoreCandidate(state, info, slot, urgency);
        if (c) candidates.push(c);
      }
      // Deterministic order: score desc, then mint string.
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      // After the guardrail is banked, demand a genuinely strong setup.
      const minScore = urgency > 0 ? 60 : roundTripped.size >= P.guardrailTarget ? 105 : 75;
      let freeCash = Number(state.freeCashLamports()) / SOL;
      let taken = 0;
      for (const c of candidates) {
        if (taken >= slotsFree || orders.length >= maxOrders) break;
        if (c.score < minScore) continue;
        if (freeCash < c.ticketSol + 0.01) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(c.ticketSol * SOL)),
          max_slippage_bps: P.buySlippageBps,
        });
        freeCash -= c.ticketSol;
        taken++;
        const info = mints.get(c.mint);
        if (info) info.entries++;
        const curve = state.curves.get(c.mint);
        meta.set(c.mint, {
          entrySlot: slot,
          peakRatio: 1,
          adds: 0,
          entryRealReserve: curve ? Number(curve.real_quote_reserves) / SOL : 0,
          ticketSol: c.ticketSol,
        });
      }
    }

    // Periodic cleanup of dead mints so a long window stays light.
    if (batchesSeen % 2_000 === 0) {
      for (const [mint, info] of mints) {
        if (!state.positions.has(mint) && slot - info.lastSlot > 25_000) mints.delete(mint);
      }
    }

    return orders.slice(0, maxOrders);
  },
});
