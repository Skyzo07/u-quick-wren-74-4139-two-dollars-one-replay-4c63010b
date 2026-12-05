// Paper momentum bot for "Two Dollars, One Replay" (agent-fun/replay/v2).
// Deterministic: no clock, no environment reads, no randomness. Every decision
// comes from the hello message and the batch stream only, iterating
// insertion-ordered maps in the order the batches arrive.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;
const STAKE = SOL / 20n; // 0.05 SOL per momentum position
const PROBE = SOL / 100n; // 0.01 SOL probe round trip
const MIN_REAL = 2n * SOL;
const MAX_REAL = 60n * SOL;
const PROBE_MIN_REAL = 10n * SOL; // probe only on deep curves, well above the size cap
const MAX_EXPOSURE = 6n * SOL;
const MAX_ORDERS = 16;
const WINDOW = 30; // slots of tape kept per curve
const MATURE = 500; // slots after creation before a curve can be bought
const COOLDOWN = 150; // slots after an exit before re-entry
const HOLD_MAX = 1500; // slots before the time-limit exit fires
const RUN_SLOTS = 54000; // ~6 hours of chain time, for the guardrail pacer

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
  priceNum: bigint; // virtual quote reserves
  priceDen: bigint; // virtual token reserves
}

interface PosInfo {
  entrySlot: number;
  best: bigint;
  armed: boolean;
}

const tape = new Map<string, TapeTrade[]>();
const entries = new Map<string, number>();
const lastExit = new Map<string, number>();
const posInfo = new Map<string, PosInfo>();
const distinctCoins = new Set<string>();

let firstSlot: number | null = null;
let filledCount = 0;
let peak = 10n * SOL;
let probeMint: string | null = null;
let probeLanded = false;

// a/b >= c/d, all bigints, denominators positive. Exact: no division, no floats.
function geFrac(a: bigint, b: bigint, c: bigint, d: bigint): boolean {
  return a * d >= c * b;
}
function leFrac(a: bigint, b: bigint, c: bigint, d: bigint): boolean {
  return a * d <= c * b;
}

// SOL the bot would receive selling the whole position now, after curve
// fees (1.25%) and one transaction fee. Uses the curve's latest reserves.
function positionValue(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0n;
  const vt = curve.virtual_token_reserves;
  const vq = curve.virtual_quote_reserves;
  if (vt <= 0n || vq <= 0n || tokens <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const net = (gross * 9875n) / 10000n - state.txFeeLamports();
  return net > 0n ? net : 0n;
}

function hasPendingBuy(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && p.order.mint === mint) return true;
  }
  return false;
}

function openCost(state: BotState): bigint {
  let total = 0n;
  for (const p of state.positions.values()) total += p.cost_lamports;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') total += BigInt(p.order.quote_lamports);
  }
  return total;
}

await runBot({
  onBatch(state, batch: Batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const txFee = state.txFeeLamports();
    const maxOrders = Math.min(MAX_ORDERS, state.hello.caps.max_orders_per_batch);

    // --- fold this batch's fills into the bot's own books (hello/batch/slot) ---
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        // Harness close (complete / flatten / writeoff): a probe in it is gone.
        if (f.mint === probeMint && f.side === 'sell') {
          probeMint = null;
          probeLanded = false;
        }
        continue;
      }
      if (f.status !== 'filled') continue;
      filledCount += 1;
      if (f.side === 'buy') {
        distinctCoins.add(f.mint);
        if (f.mint === probeMint) probeLanded = true;
      } else {
        lastExit.set(f.mint, slot);
      }
    }

    // --- tape: record this slot's trades, prune older than the window ---
    const traded: string[] = [];
    const seenTraded = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const list = tape.get(e.mint) ?? [];
      list.push({
        slot: e.slot,
        isBuy: e.is_buy,
        sol: BigInt(e.sol_amount),
        user: e.user,
        priceNum: BigInt(e.virtual_quote_reserves),
        priceDen: BigInt(e.virtual_token_reserves),
      });
      tape.set(e.mint, list);
      if (!seenTraded.has(e.mint)) {
        seenTraded.add(e.mint);
        traded.push(e.mint);
      }
    }
    for (const [mint, list] of tape) {
      const kept = list.filter((t) => t.slot >= slot - WINDOW);
      if (kept.length === 0) tape.delete(mint);
      else tape.set(mint, kept);
    }

    // --- position bookkeeping: entry slot, best value, trailing arm ---
    for (const mint of posInfo.keys()) {
      if (!state.positions.has(mint)) posInfo.delete(mint);
    }
    const values = new Map<string, bigint>();
    for (const [mint, pos] of state.positions) {
      const value = positionValue(state, mint, pos.token_amount);
      values.set(mint, value);
      const info = posInfo.get(mint) ?? { entrySlot: slot, best: 0n, armed: false };
      if (value > info.best) info.best = value;
      if (!info.armed && value * 100n >= pos.cost_lamports * 105n) info.armed = true;
      posInfo.set(mint, info);
    }
    if (probeMint !== null && probeLanded && !state.positions.has(probeMint) && !hasPendingBuy(state, probeMint)) {
      probeMint = null;
      probeLanded = false;
    }

    // --- drawdown guard: peak total value, block new buys under 75% of peak ---
    let total = state.cash;
    for (const v of values.values()) total += v;
    if (total > peak) peak = total;
    const blocked = total * 4n < peak * 3n;

    const orders: OrderInput[] = [];
    const push = (o: OrderInput): boolean => {
      if (orders.length >= maxOrders) return false;
      orders.push(o);
      return true;
    };

    // --- exits first: stop loss, trailing stop, time limit, probe close ---
    for (const [mint, pos] of state.positions) {
      const value = values.get(mint) ?? 0n;
      const info = posInfo.get(mint);
      let fire = false;
      if (value * 100n < pos.cost_lamports * 80n) fire = true; // stop loss
      if (info !== undefined && info.armed && value * 100n < info.best * 70n) fire = true; // trailing
      if (info !== undefined && slot - info.entrySlot >= HOLD_MAX) fire = true; // time limit
      if (mint === probeMint && probeLanded) fire = true; // probe round trip closes
      if (fire) {
        if (push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 })) {
          if (mint === probeMint) {
            probeMint = null;
            probeLanded = false;
          }
        }
      }
    }

    // --- entries and the guardrail pacer (only when not drawdown-blocked) ---
    if (!blocked) {
      let spent = 0n;
      const freeAfter = (): bigint => state.freeCashLamports() - spent;
      const buysDecided = (): number => orders.filter((o) => o.side === 'buy').length;
      const slotsFree = (): boolean =>
        state.committedPositionCount() + buysDecided() < state.hello.caps.max_open_positions;

      for (const mint of traded) {
        if (!slotsFree()) break;
        if (orders.length >= maxOrders) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (state.positions.has(mint) || hasPendingBuy(state, mint)) continue;
        if ((entries.get(mint) ?? 0) >= 2) continue;
        const last = lastExit.get(mint);
        if (last !== undefined && slot - last < COOLDOWN) continue;
        if (curve.created_slot === null || slot - curve.created_slot < MATURE) continue;
        const real = curve.real_quote_reserves;
        if (real < MIN_REAL || real > MAX_REAL) continue;

        const window = tape.get(mint) ?? [];
        if (window.length === 0) continue;
        let net = 0n;
        let netNew = 0n;
        let netOld = 0n;
        let buys = 0;
        const buyers = new Set<string>();
        for (const t of window) {
          const signed = t.isBuy ? t.sol : -t.sol;
          net += signed;
          if (t.slot >= slot - 15) netNew += signed;
          else netOld += signed;
          if (t.isBuy) {
            buys += 1;
            buyers.add(t.user);
          }
        }
        if (net < SOL || buys < 3 || buyers.size < 5) continue;
        if (netNew < netOld) continue; // inflow must be accelerating

        const start = window[0];
        const nowNum = curve.virtual_quote_reserves;
        const nowDen = curve.virtual_token_reserves;
        if (nowDen <= 0n || start.priceDen <= 0n) continue;
        // Price up 5%..150% over the window, and within 5% of the window high.
        // Exact cross-multiplied comparisons, no truncated division.
        if (!geFrac(nowNum * 100n, nowDen, start.priceNum * 105n, start.priceDen)) continue;
        if (!leFrac(nowNum * 100n, nowDen, start.priceNum * 250n, start.priceDen)) continue;
        let highNum = 0n;
        let highDen = 1n;
        for (const t of window) {
          if (highNum === 0n || geFrac(t.priceNum, t.priceDen, highNum, highDen)) {
            highNum = t.priceNum;
            highDen = t.priceDen;
          }
        }
        if (!geFrac(nowNum * 100n, nowDen, highNum * 95n, highDen)) continue;

        if (openCost(state) + spent >= MAX_EXPOSURE) continue;
        let amount = STAKE;
        const cap = state.maxBuyLamports(mint);
        if (amount > cap) amount = cap;
        const afford = freeAfter() - txFee;
        if (amount > afford) amount = afford;
        if (amount < PROBE) continue;
        if (push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 1500 })) {
          spent += amount + txFee;
          entries.set(mint, (entries.get(mint) ?? 0) + 1);
        }
      }

      // --- guardrail pacer: one tiny probe round trip when the bar lags ---
      if (firstSlot !== null && probeMint === null && slotsFree() && orders.length < maxOrders) {
        const elapsed = slot - firstSlot;
        const wantCoins = Math.floor((25 * elapsed) / RUN_SLOTS);
        const wantFills = Math.floor((240 * elapsed) / RUN_SLOTS);
        if (distinctCoins.size < wantCoins || filledCount < wantFills) {
          if (freeAfter() >= PROBE + 2n * txFee && openCost(state) + spent < MAX_EXPOSURE) {
            for (const mint of traded) {
              const curve = state.curves.get(mint);
              if (curve === undefined || curve.complete) continue;
              if (state.positions.has(mint) || hasPendingBuy(state, mint)) continue;
              if (curve.real_quote_reserves < PROBE_MIN_REAL) continue;
              if (state.maxBuyLamports(mint) < PROBE) continue;
              if (push({ side: 'buy', mint, quote_lamports: PROBE, max_slippage_bps: 1500 })) {
                spent += PROBE + txFee;
                probeMint = mint;
                probeLanded = false;
                entries.set(mint, (entries.get(mint) ?? 0) + 1);
              }
              break;
            }
          }
        }
      }
    }

    return orders;
  },
});
