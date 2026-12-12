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
  const ticket = ticketForScore(score, urgency, capSol);
  if (ticket < 0.015) return null; // must clear the 0.01 SOL round-trip floor
  return { mint: info.mint, score, ticketSol: ticket };
}

/** Ticket size for a scored candidate, clamped to 95% of the order cap. */
function ticketForScore(score: number, urgency: number, capSol: number): number {
  let ticket = urgency > 0 ? P.guardrailTicketSol : P.baseTicketSol;
  if (score >= 95) ticket = P.strongTicketSol;
  else if (score >= 75) ticket = Math.max(ticket, 0.1);
  return Math.min(ticket, capSol * 0.95);
}

/** Minimum entry score: relaxed while banking the guardrail, strict after. */
function minScoreFor(urgency: number, roundTrippedCount: number): number {
  return urgency > 0 ? 60 : roundTrippedCount >= P.guardrailTarget ? 105 : 75;
}

/** Tranche-add size: 70% of the entry ticket, capped by order cap and cost cap. */
function addAmountSol(ticketSol: number, capSol: number, costSol: number): number {
  return Math.min(ticketSol * 0.7, capSol * 0.95, P.maxPositionCostSol - costSol);
}

interface ExitInputs {
  ratio: number; // sell value / cost, fees included
  peakRatio: number | null; // null when there is no position meta
  heldSlots: number;
  flow: Flow | null;
  creatorSoldSol: number | null; // null when the mint is unknown
  entryRealReserve: number | null; // null unless meta and mint are both known
  realReserveNow: number;
}

/** Mechanical exit predicate: stop, target, trail, time, flow, creator, drain. */
function shouldExit(x: ExitInputs): boolean {
  if (x.ratio - 1 <= P.stopLoss) return true;
  if (x.ratio - 1 >= P.takeProfit) return true;
  if (
    x.peakRatio !== null &&
    x.peakRatio - 1 >= P.trailArm &&
    x.ratio < x.peakRatio * (1 - P.trailGiveBack)
  ) {
    return true;
  }
  if (x.heldSlots > P.hardTimeStopSlots) return true;
  if (x.heldSlots > P.timeStopSlots && x.ratio < 1.05) return true;
  if (
    x.heldSlots > 250 &&
    x.flow &&
    x.flow.sellers >= 4 &&
    x.flow.sellSol > x.flow.buySol * 1.6 &&
    x.flow.sellSol > 0.8
  ) {
    return true; // flow fade: sellers have taken over
  }
  if (x.creatorSoldSol !== null && x.creatorSoldSol > 3 && x.heldSlots > 100) return true;
  if (
    x.entryRealReserve !== null &&
    x.entryRealReserve > 0 &&
    x.realReserveNow < x.entryRealReserve * 0.7 &&
    x.ratio < 1.1
  ) {
    return true; // reserve draining away under us
  }
  return false;
}

/**
 * Deterministic self-checks for `node main.ts --verify`: exercises the pure
 * strategy helpers (sizing caps, fee accounting, exit predicates, guardrail
 * pacing, candidate scoring) on synthetic inputs. Never runs in grading —
 * the harness invokes the bot with no arguments — and touches no state that
 * survives the process, since verify mode exits before runBot starts.
 * Returns a process exit code: 0 when every check passes, 1 otherwise.
 */
function runVerify(): number {
  let passed = 0;
  const failures: string[] = [];
  const check = (name: string, ok: boolean): void => {
    if (ok) passed++;
    else failures.push(name);
  };
  const approx = (name: string, actual: number, expected: number): void =>
    check(`${name} (got ${actual}, want ${expected})`, Math.abs(actual - expected) < 1e-9);

  const makeInfo = (over: Partial<MintInfo>): MintInfo => ({
    mint: 'VerifyMint1111111111111111111111111111111',
    createdSlot: 5_000,
    creator: 'creator',
    firstPrice: 1,
    peakPrice: 2.2,
    peakSlot: 9_900,
    lastPrice: 2,
    lastSlot: 10_000,
    trades: [],
    prices: [
      { slot: 8_000, price: 1 },
      { slot: 10_000, price: 2 },
    ],
    entries: 0,
    cooldownUntil: 0,
    creatorSoldSol: 0,
    lastBigSellSlot: -1_000_000,
    ...over,
  });
  const mockState = (realReserveSol: number, capLamports: bigint): BotState =>
    ({
      curves: new Map([
        [
          'VerifyMint1111111111111111111111111111111',
          {
            complete: false,
            real_quote_reserves: BigInt(Math.round(realReserveSol * SOL)),
            virtual_quote_reserves: 50_000_000_000n,
            virtual_token_reserves: 1_000_000_000_000n,
          },
        ],
      ]),
      hello: { fees: { protocol_bps_fallback: 100, creator_bps_fallback: 25 } },
      maxBuyLamports: () => capLamports,
      txFeeLamports: () => 5_000n,
    }) as unknown as BotState;

  // priceOf: plain reserve ratio, empty curve guarded.
  approx('priceOf ratio', priceOf(2_000_000_000n, 1_000_000n), 2_000);
  check('priceOf zero tokens', priceOf(2_000_000_000n, 0n) === 0);

  // flowSince: window boundary inclusive, distinct users, older trades cut.
  const flowInfo = makeInfo({
    trades: [
      { slot: 9_600, buy: true, sol: 9, user: 'old' },
      { slot: 9_700, buy: true, sol: 0.5, user: 'a' },
      { slot: 9_800, buy: true, sol: 0.5, user: 'a' },
      { slot: 9_900, buy: true, sol: 1, user: 'b' },
      { slot: 9_950, buy: false, sol: 0.4, user: 'c' },
    ],
  });
  const flow = flowSince(flowInfo, 10_000, 300);
  check('flowSince distinct buyers', flow.buyers === 2);
  check('flowSince sellers', flow.sellers === 1);
  approx('flowSince buySol', flow.buySol, 2);
  approx('flowSince sellSol', flow.sellSol, 0.4);

  // priceAgo: last price at/before the lookback, else first-seen fallback.
  const priceInfo = makeInfo({
    firstPrice: 0.8,
    prices: [
      { slot: 8_000, price: 1 },
      { slot: 8_500, price: 1.5 },
      { slot: 10_000, price: 2 },
    ],
  });
  approx('priceAgo lookback', priceAgo(priceInfo, 10_000, 1_500), 1.5);
  approx('priceAgo fallback', priceAgo(priceInfo, 10_000, 5_000), 0.8);

  // Ticket sizing: guardrail/base/strong tiers and the 95%-of-cap clamp.
  approx('ticket base', ticketForScore(50, 0, 10), P.baseTicketSol);
  approx('ticket guardrail', ticketForScore(50, 1, 10), P.guardrailTicketSol);
  approx('ticket mid score', ticketForScore(80, 0, 10), 0.1);
  approx('ticket strong', ticketForScore(100, 0, 10), P.strongTicketSol);
  approx('ticket cap clamp', ticketForScore(100, 0, 0.1), 0.095);
  check('ticket dust below floor', ticketForScore(50, 0, 0.01) < 0.015);

  // Tranche adds: 70% of ticket, order-cap clamp, position-cost clamp.
  approx('add 70% of ticket', addAmountSol(0.1, 10, 0.05), 0.07);
  approx('add cap clamp', addAmountSol(0.18, 0.1, 0), 0.095);
  approx('add cost clamp', addAmountSol(0.18, 10, 0.25), 0.05);

  // Entry score bar by guardrail phase.
  check('minScore guardrail', minScoreFor(1, 0) === 60);
  check('minScore normal', minScoreFor(0, 0) === 75);
  check('minScore banked', minScoreFor(0, P.guardrailTarget) === 105);

  // Fee accounting: curve gross, minus 125 bps combined fee, minus tx fee.
  const feeState = mockState(20, 200_000_000n);
  const mint = 'VerifyMint1111111111111111111111111111111';
  const gross = (10_000_000_000 * 50_000_000_000) / 1_010_000_000_000 / SOL;
  approx(
    'sellValueSol fees out',
    sellValueSol(feeState, mint, 10_000_000_000n),
    gross * (1 - 125 / 10_000) - 5_000 / SOL,
  );
  check('sellValueSol zero tokens', sellValueSol(feeState, mint, 0n) === 0);
  check('sellValueSol unknown mint', sellValueSol(feeState, 'nope', 10n) === 0);

  // Exit predicates, each isolated against a healthy-hold baseline.
  const healthy: ExitInputs = {
    ratio: 1.02,
    peakRatio: 1.05,
    heldSlots: 100,
    flow: null,
    creatorSoldSol: 0,
    entryRealReserve: 20,
    realReserveNow: 19,
  };
  check('exit healthy hold', !shouldExit(healthy));
  check('exit stop-loss', shouldExit({ ...healthy, ratio: 0.89 }));
  check('exit take-profit', shouldExit({ ...healthy, ratio: 1.25 }));
  check('exit trailing stop', shouldExit({ ...healthy, ratio: 1.04, peakRatio: 1.2 }));
  check('exit trail not triggered', !shouldExit({ ...healthy, ratio: 1.06, peakRatio: 1.2 }));
  check('exit time stop', shouldExit({ ...healthy, ratio: 1.04, heldSlots: 2_801 }));
  check('exit time stop progressing', !shouldExit({ ...healthy, ratio: 1.06, heldSlots: 2_801 }));
  check('exit hard time stop', shouldExit({ ...healthy, ratio: 1.06, heldSlots: 11_001 }));
  const fade: Flow = { buyers: 2, sellers: 4, buySol: 0.5, sellSol: 1 };
  check('exit flow fade', shouldExit({ ...healthy, heldSlots: 300, flow: fade }));
  check('exit flow fade too early', !shouldExit({ ...healthy, heldSlots: 250, flow: fade }));
  check('exit creator dump', shouldExit({ ...healthy, heldSlots: 101, creatorSoldSol: 3.5 }));
  check('exit creator dump too early', !shouldExit({ ...healthy, creatorSoldSol: 3.5 }));
  check(
    'exit reserve drain',
    shouldExit({ ...healthy, ratio: 1.05, peakRatio: null, realReserveNow: 13 }),
  );
  check(
    'exit drain but in profit',
    !shouldExit({ ...healthy, ratio: 1.15, peakRatio: null, realReserveNow: 13 }),
  );

  // Guardrail pacing: wanted round trips ramp with elapsed slots, open
  // positions count toward the target, and a banked guardrail needs none.
  firstSlot = 1_000;
  boughtFilled.clear();
  roundTripped.clear();
  check('guardrail urgency at start', guardrailUrgency(1_000) === 3);
  check('guardrail urgency ramps', guardrailUrgency(15_000) === 13);
  check('guardrail urgency capped', guardrailUrgency(1_000_000) === P.guardrailTarget);
  boughtFilled.add('open-a');
  boughtFilled.add('open-b');
  check('guardrail open positions count', guardrailUrgency(15_000) === 11);
  boughtFilled.clear();
  for (let i = 0; i < P.guardrailTarget; i++) roundTripped.add(`done-${i}`);
  check('guardrail banked', guardrailUrgency(15_000) === 0);
  roundTripped.clear();
  firstSlot = -1;

  // Candidate scoring end to end on a synthetic dip-in-uptrend setup:
  // 10 buyers x 0.3 SOL vs one 0.1 SOL sell, price 2x trend, dip to 0.91
  // of peak, 20 SOL reserve -> score 85.4, ticket lifted to 0.1 SOL.
  const trades: TradeMark[] = [];
  for (let i = 0; i < 10; i++) {
    trades.push({ slot: 9_800 + i, buy: true, sol: 0.3, user: `buyer-${i}` });
  }
  trades.push({ slot: 9_900, buy: false, sol: 0.1, user: 'seller' });
  const candidate = makeInfo({ trades });
  const scored = scoreCandidate(mockState(20, 200_000_000n), candidate, 10_000, 0);
  check('candidate accepted', scored !== null);
  if (scored) {
    approx('candidate score', scored.score, 85.4);
    approx('candidate ticket', scored.ticketSol, 0.1);
  }
  const state20 = mockState(20, 200_000_000n);
  check(
    'candidate creator exiting rejected',
    scoreCandidate(state20, makeInfo({ trades, creatorSoldSol: 2.5 }), 10_000, 0) === null,
  );
  check(
    'candidate cooldown rejected',
    scoreCandidate(state20, makeInfo({ trades, cooldownUntil: 10_001 }), 10_000, 0) === null,
  );
  check(
    'candidate max entries rejected',
    scoreCandidate(state20, makeInfo({ trades, entries: P.maxEntriesPerMint }), 10_000, 0) ===
      null,
  );
  check(
    'candidate recent dump rejected',
    scoreCandidate(state20, makeInfo({ trades, lastBigSellSlot: 9_970 }), 10_000, 0) === null,
  );
  check(
    'candidate collapsed dip rejected',
    scoreCandidate(state20, makeInfo({ trades, peakPrice: 4 }), 10_000, 0) === null,
  );
  check(
    'candidate thin reserve rejected',
    scoreCandidate(mockState(1, 200_000_000n), candidate, 10_000, 0) === null,
  );

  // Tunable invariants the strategy silently relies on.
  check('P dip band ordered', P.dipMin < P.dipMax && P.dipMax < 1);
  check('P stop below target', P.stopLoss < 0 && P.takeProfit > P.trailArm);
  check('P ticket tiers ordered', P.guardrailTicketSol < P.baseTicketSol);
  check('P strong within cost cap', P.strongTicketSol <= P.maxPositionCostSol);
  check('P guardrail above floor', P.guardrailTarget > 20);
  check('P slippage sane', P.buySlippageBps > 0 && P.buySlippageBps < P.sellSlippageBps);

  for (const f of failures) console.error(`verify FAIL: ${f}`);
  console.log(`verify: ${passed}/${passed + failures.length} checks passed`);
  return failures.length === 0 ? 0 : 1;
}

if (process.argv.includes('--verify')) {
  process.exit(runVerify());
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

      const curveNow = state.curves.get(mint);
      const exit = shouldExit({
        ratio,
        peakRatio: m ? m.peakRatio : null,
        heldSlots,
        flow,
        creatorSoldSol: info ? info.creatorSoldSol : null,
        entryRealReserve: m && info ? m.entryRealReserve : null,
        realReserveNow: curveNow ? Number(curveNow.real_quote_reserves) / SOL : 0,
      });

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
        const add = addAmountSol(m.ticketSol, capSol, costSol);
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
      const minScore = minScoreFor(urgency, roundTripped.size);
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
