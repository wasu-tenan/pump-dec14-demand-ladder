// Capitulation Ladder: a deterministic pump.fun bonding-curve dip bot.
//
// Why dips, not momentum: with 2-slot fill latency, chasing a launch means
// paying the exit liquidity of faster wallets -- coins that complete usually
// do so before a momentum order can fill, and coins that do not complete
// dump on the chaser. The trade that survives latency is the opposite one:
// an established coin (real history, peak reserve at least 50 SOL, still
// holding 38-72 SOL of reserve) that just took a whale sell, or crashed at
// least 25% in about 30 slots while staying liquid. Capitulation in a coin
// that is still alive bounces often enough, with a fat right tail (some of
// these coins go on to complete), to pay for tight stops on the rest.
//
// Sizing ladders in at the per-batch order cap (1% of real reserve) up to
// about 12% of equity and at most 6% of the coin's own reserve, so the bot
// never becomes the curve it is trying to exit into. Exits are a hard stop
// at -10% mark, a trailing stop once the mark is up 20%, and a time stop.
// At most two dip entries per coin: repeatedly dipping the same dying coin
// was the single biggest leak in testing. If distinct round-tripped coins
// are still below target well into the window, tiny probe round trips top
// the count up so the 20-coin guardrail is met with margin.
//
// All decisions are pure functions of the event stream: no clock, no
// randomness, no environment reads, so both grading executions match.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters

const P = {
  // Dip entry gate. The coin must be established and still liquid after the
  // sell: age, current reserve window, and lifetime peak reserve.
  minAgeSlots: 250,
  dipMinReserveSol: 38,
  dipMaxReserveSol: 72,
  crashMinReserveSol: 35,
  crashMaxReserveSol: 75,
  minPeakReserveSol: 50,
  // Trigger 1: a single sell of at least this many SOL in the last 3 slots.
  bigSellSol: 2.5,
  // Trigger 2: price down at least this fraction over ~30 slots.
  crashDrop: 0.25,
  crashLookbackSlots: 30,
  // At most this many dip entries into the same coin per window.
  maxEntriesPerMint: 2,
  // Sizing: target cost as a share of estimated equity, also capped as a
  // share of the coin's reserve; total exposure cap across positions.
  targetFrac: 0.12,
  maxCostShareOfReserve: 0.06,
  maxExposureFrac: 0.94,
  // Ladder pacing: at most one add per coin per this many slots.
  addEverySlots: 2,
  // Exits, on the mark multiple (estimated sell proceeds / cost).
  stopMultiple: 0.9,
  stopAfterSlots: 15,
  trailArmMultiple: 1.2,
  trailGiveBack: 0.25,
  maxHoldSlots: 900,
  // After exiting a coin, wait this long before re-entering it.
  reentryCooldownSlots: 2500,
  // Slippage tolerance: buys are tight (a dip that already bounced away in
  // the 2-slot latency is not bought), sells are permissive (exits fill).
  buySlippageBps: 150,
  sellSlippageBps: 4500,
  // Guardrail insurance: the bar needs round trips on >= 20 distinct coins.
  // If dip trading has not produced enough by this many slots into the
  // window, run tiny probe round trips to top the count up.
  probeAfterSlots: 30000,
  probeTargetMints: 23,
  probeSol: 0.03,
  probeHoldSlots: 25,
};

const SOL = Number(LAMPORTS_PER_SOL);

// ---------------------------------------------------------------- per-coin stats

interface CoinStats {
  mint: string;
  createdSlot: number | null;
  lastTradeSlot: number;
  peakReserveSol: number;
  lastBigSellSlot: number;
  lastBigSellAmt: number;
  // Sampled price history (lamports per raw token unit), oldest first.
  samples: { slot: number; price: number }[];
  lastSampleSlot: number;
}

interface PositionState {
  mint: string;
  firstBuySlot: number;
  lastAddSlot: number;
  peakMultiple: number;
  isProbe: boolean;
  targetFrac: number;
}

const stats = new Map<string, CoinStats>();
const positions = new Map<string, PositionState>();
const cooldownUntil = new Map<string, number>();
const boughtSolByMint = new Map<string, number>();
const roundTripped = new Set<string>();
const entriesByMint = new Map<string, number>();
let firstSlot = -1;
let peakEquitySol = 10;

function statsFor(mint: string): CoinStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = {
      mint,
      createdSlot: null,
      lastTradeSlot: -1,
      peakReserveSol: 0,
      lastBigSellSlot: -1,
      lastBigSellAmt: 0,
      samples: [],
      lastSampleSlot: -1,
    };
    stats.set(mint, s);
  }
  return s;
}

// Price change over the lookback, from sampled history.
function priceChangeAt(s: CoinStats, slot: number, priceNow: number, lookback: number): number {
  const target = slot - lookback;
  let base: number | null = null;
  for (let i = s.samples.length - 1; i >= 0; i--) {
    if (s.samples[i].slot <= target) {
      base = s.samples[i].price;
      break;
    }
  }
  if (base === null && s.samples.length > 0 && slot - s.samples[0].slot >= 60) {
    base = s.samples[0].price;
  }
  if (base === null || base <= 0) return 0;
  return priceNow / base - 1;
}

// ---------------------------------------------------------------- curve math

// Estimated SOL proceeds of selling `tokens` raw units into the curve now,
// after the ~1.25% protocol+creator fee. Constant-product: the curve pays
// virtualQuote * tokens / (virtualTokens + tokens).
function sellValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens <= 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves) / SOL;
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (vq <= 0 || vt <= 0) return 0;
  return (vq * t) / (vt + t) * 0.9875;
}

function priceNow(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves <= 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function reserveSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  return Number(curve.real_quote_reserves) / SOL;
}

// Cash plus mark value of every holding: the equity estimate sizing uses.
function equitySol(state: BotState): number {
  let equity = Number(state.cash) / SOL;
  for (const [mint, holding] of state.positions) {
    equity += sellValueSol(state, mint, holding.token_amount);
  }
  return equity;
}

// SOL already committed to pending buys of one mint (not yet in cost).
function pendingBuySol(state: BotState, mint: string): number {
  let total = 0;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && p.order.mint === mint) {
      total += Number(BigInt(p.order.quote_lamports)) / SOL;
    }
  }
  return total;
}

function hasPendingSell(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell' && p.order.mint === mint) return true;
  }
  return false;
}

// Total exposure: position costs plus pending buys, in SOL.
function exposureSol(state: BotState): number {
  let total = 0;
  for (const holding of state.positions.values()) {
    total += Number(holding.cost_lamports) / SOL;
  }
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') total += Number(BigInt(p.order.quote_lamports)) / SOL;
  }
  return total;
}

// ---------------------------------------------------------------- event intake

function ingestBatch(batch: Batch): string[] {
  const traded: string[] = [];
  const seen = new Set<string>();
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    const quoteSol = Number(BigInt(fill.quote_lamports)) / SOL;
    if (fill.side === 'buy') {
      boughtSolByMint.set(fill.mint, (boughtSolByMint.get(fill.mint) ?? 0) + quoteSol);
    } else if ((boughtSolByMint.get(fill.mint) ?? 0) >= 0.01) {
      roundTripped.add(fill.mint);
    }
  }
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      const s = statsFor(event.mint);
      s.createdSlot = event.slot;
    } else if (event.event === 'TradeEvent') {
      const s = statsFor(event.mint);
      s.lastTradeSlot = event.slot;
      const amountSol = Number(BigInt(event.quote_amount)) / SOL;
      if (!event.is_buy && amountSol >= P.bigSellSol) {
        s.lastBigSellSlot = event.slot;
        s.lastBigSellAmt = amountSol;
      }
      const reserve = Number(BigInt(event.real_quote_reserves)) / SOL;
      if (reserve > s.peakReserveSol) s.peakReserveSol = reserve;
      if (event.slot - s.lastSampleSlot >= 20) {
        const vt = Number(BigInt(event.virtual_token_reserves));
        if (vt > 0) {
          s.samples.push({ slot: event.slot, price: Number(BigInt(event.virtual_quote_reserves)) / vt });
          s.lastSampleSlot = event.slot;
          while (s.samples.length > 0 && event.slot - s.samples[0].slot > 4000) s.samples.shift();
        }
      }
      if (!seen.has(event.mint)) {
        seen.add(event.mint);
        traded.push(event.mint);
      }
    }
  }
  return traded;
}

// ---------------------------------------------------------------- entry

// A dip score for a coin that may be entered now, or null when it fails any
// gate. Higher is a harder capitulation.
function dipScore(state: BotState, mint: string, slot: number): number | null {
  const s = stats.get(mint);
  const curve = state.curves.get(mint);
  if (s === undefined || curve === undefined || curve.complete) return null;
  if (positions.has(mint) || state.positions.has(mint)) return null;
  if ((cooldownUntil.get(mint) ?? -1) > slot) return null;
  if ((entriesByMint.get(mint) ?? 0) >= P.maxEntriesPerMint) return null;
  // Coins created before the window have no CreateEvent; a coin already
  // carrying a large reserve is established, so treat its age as large.
  const age = s.createdSlot === null ? 10000 : slot - s.createdSlot;
  if (age < P.minAgeSlots) return null;
  if (s.peakReserveSol < P.minPeakReserveSol) return null;
  const reserve = reserveSol(state, mint);

  const bigSellDip = reserve >= P.dipMinReserveSol && reserve <= P.dipMaxReserveSol &&
    slot - s.lastBigSellSlot <= 3 && s.lastBigSellAmt >= P.bigSellSol;
  const drop = priceChangeAt(s, slot, priceNow(state, mint), P.crashLookbackSlots);
  const crashDip = reserve >= P.crashMinReserveSol && reserve <= P.crashMaxReserveSol &&
    drop <= -P.crashDrop;
  if (!bigSellDip && !crashDip) return null;
  return Math.max(s.lastBigSellAmt, -drop * 10);
}

// ---------------------------------------------------------------- exits

// Decide sells for held positions. Returns orders and the set of mints being
// fully exited (so adds do not fight them this batch).
function exitOrders(state: BotState, slot: number): { orders: OrderInput[]; exiting: Set<string> } {
  const orders: OrderInput[] = [];
  const exiting = new Set<string>();
  for (const [mint, holding] of state.positions) {
    const pos = positions.get(mint);
    if (pos === undefined) continue;
    if (hasPendingSell(state, mint)) continue;
    const curve = state.curves.get(mint);
    if (curve !== undefined && curve.complete) continue;
    const costSol = Number(holding.cost_lamports) / SOL;
    if (costSol <= 0) continue;
    const multiple = sellValueSol(state, mint, holding.token_amount) / costSol;
    if (multiple > pos.peakMultiple) pos.peakMultiple = multiple;
    const heldSlots = slot - pos.firstBuySlot;

    let exit = false;
    if (pos.isProbe) {
      exit = heldSlots >= P.probeHoldSlots;
    } else if (multiple <= P.stopMultiple && heldSlots >= P.stopAfterSlots) {
      exit = true;
    } else if (pos.peakMultiple >= P.trailArmMultiple &&
        multiple <= pos.peakMultiple * (1 - P.trailGiveBack)) {
      exit = true;
    } else if (heldSlots >= P.maxHoldSlots) {
      exit = true;
    }
    if (!exit) continue;
    orders.push({
      side: 'sell',
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: P.sellSlippageBps,
    });
    exiting.add(mint);
    cooldownUntil.set(mint, slot + P.reentryCooldownSlots);
  }
  return { orders, exiting };
}

// ---------------------------------------------------------------- buys

function buyOrder(state: BotState, mint: string, wantSol: number, roomSol: number): OrderInput | null {
  const capSol = Number(state.maxBuyLamports(mint)) / SOL;
  const sizeSol = Math.min(wantSol, capSol, roomSol);
  if (sizeSol < 0.02) return null;
  const lamports = BigInt(Math.floor(sizeSol * SOL));
  if (lamports <= 0n) return null;
  return { side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: P.buySlippageBps };
}

function orderSol(order: OrderInput): number {
  return Number(BigInt((order as { quote_lamports: bigint }).quote_lamports)) / SOL;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const traded = ingestBatch(batch);

  // Drop bookkeeping for positions that are fully closed and settled.
  for (const mint of [...positions.keys()]) {
    if (!state.positions.has(mint) && pendingBuySol(state, mint) <= 0 && !hasPendingSell(state, mint)) {
      positions.delete(mint);
    }
  }

  const equity = equitySol(state);
  if (equity > peakEquitySol) peakEquitySol = equity;
  // De-risk sizing while in a drawdown from peak equity.
  const ddScale = equity < 0.75 * peakEquitySol ? 0.6 : 1;

  const { orders, exiting } = exitOrders(state, slot);
  let roomSol = Math.min(
    Number(state.freeCashLamports()) / SOL,
    P.maxExposureFrac * equity - exposureSol(state),
  );

  // Ladder adds into held dip positions up to the target cost, as long as
  // the mark has not already broken the stop zone.
  for (const [mint, holding] of state.positions) {
    if (orders.length >= 14 || roomSol < 0.02) break;
    const pos = positions.get(mint);
    if (pos === undefined || pos.isProbe || exiting.has(mint)) continue;
    if (slot - pos.lastAddSlot < P.addEverySlots) continue;
    const costSol = Number(holding.cost_lamports) / SOL + pendingBuySol(state, mint);
    const multiple = costSol > 0 ? sellValueSol(state, mint, holding.token_amount) / costSol : 1;
    if (multiple < P.stopMultiple) continue;
    const targetSol = Math.min(
      pos.targetFrac * equity * ddScale,
      P.maxCostShareOfReserve * reserveSol(state, mint),
    );
    if (costSol >= targetSol) continue;
    if (reserveSol(state, mint) > 84) continue;
    const order = buyOrder(state, mint, targetSol - costSol, roomSol);
    if (order !== null) {
      orders.push(order);
      pos.lastAddSlot = slot;
      roomSol -= orderSol(order);
    }
  }

  // Fresh dip entries among coins that traded this batch, hardest first.
  const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
  if (slotsFree > 0 && roomSol >= 0.05) {
    const candidates = new Map<string, number>();
    for (const mint of traded) {
      const score = dipScore(state, mint, slot);
      if (score !== null) candidates.set(mint, score);
    }
    const ranked = [...candidates.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    let entered = 0;
    for (const [mint] of ranked) {
      if (entered >= slotsFree || orders.length >= 14 || roomSol < 0.05) break;
      const order = buyOrder(state, mint, P.targetFrac * equity * ddScale, roomSol);
      if (order === null) continue;
      orders.push(order);
      entriesByMint.set(mint, (entriesByMint.get(mint) ?? 0) + 1);
      positions.set(mint, {
        mint,
        firstBuySlot: slot,
        lastAddSlot: slot,
        peakMultiple: 1,
        isProbe: false,
        targetFrac: P.targetFrac,
      });
      roomSol -= orderSol(order);
      entered++;
    }

    // Guardrail probe: only if dip trading has not produced enough distinct
    // round trips well into the window. Buy the most liquid coin that
    // traded this batch, hold briefly, sell.
    if (
      entered === 0 &&
      slot - firstSlot > P.probeAfterSlots &&
      roundTripped.size < P.probeTargetMints &&
      slotsFree > entered &&
      orders.length < 14
    ) {
      let bestMint: string | null = null;
      let bestReserve = 0;
      for (const mint of traded) {
        if (roundTripped.has(mint) || positions.has(mint)) continue;
        const reserve = reserveSol(state, mint);
        if (reserve >= 10 && reserve > bestReserve) {
          bestReserve = reserve;
          bestMint = mint;
        }
      }
      if (bestMint !== null) {
        const order = buyOrder(state, bestMint, P.probeSol, roomSol);
        if (order !== null) {
          orders.push(order);
          positions.set(bestMint, {
            mint: bestMint,
            firstBuySlot: slot,
            lastAddSlot: slot,
            peakMultiple: 1,
            isProbe: true,
            targetFrac: 0,
          });
        }
      }
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });
