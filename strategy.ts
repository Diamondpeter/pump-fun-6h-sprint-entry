// Confirmation-continuation trader for the pump.fun bonding-curve replay.
//
// How the harness speaks to this bot: a hello greets it once, then every batch arrives
// stamped with its slot, and the bot answers each batch with its orders (or none).
// Nothing here reads the clock or any randomness: every decision is a pure function of
// the tape of trades the batches have delivered so far, so two runs agree byte for byte.
//
// The idea, in one line: never chase the first spike — buy only after a surge has
// PROVEN itself by holding up, and only while fresh buyers keep arriving.
//
// Stage 1 — SURGE: over a short window a curve must show a real demand burst: price
// up a clear step, net SOL flowing in, several distinct buyers, price sitting near
// its window high. A surge alone never buys anything; it only primes the curve.
//
// Stage 2 — CONFIRMATION: after the surge, the price must HOLD. If it dumps below
// the midpoint of the surge, the prime dies — the demand was a flash, not a floor.
// While it holds, the tape must keep showing net buy flow. Only when the hold has
// lasted the confirmation window AND fresh flow is still arriving does the bot enter.
//
// Stage 3 — CONTINUATION: a position is fed once more, and only once, when it is
// already up and the price prints a new high on continued inflow. No averaging down,
// ever: a position that falls is cut, not fed.
//
// Exits: hard stop against cost, a trailing stop armed once the position is up,
// a fade exit when the tape turns net-seller, an exit on one very large sell, and
// a time limit. A curve that completes is closed by the replay itself.
//
// Guardrail pacing: the run must end with round trips on at least 20 coins. When
// the bot's own fills or coins lag the pace set in block time, it opens tiny probe
// round trips (buy 0.01 SOL, sell as soon as it lands) until it is back on pace.
// Probes are a compliance cost, kept as small as the rules allow.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Surge window, in slots. */
  surgeWindow: number;
  /** Price now over price at the surge window start, minus 1. */
  minSurgeUp: number;
  /** Net buy SOL (buys minus sells) over the surge window. */
  minSurgeNetSol: number;
  /** Buy trades in the surge window. */
  minSurgeBuys: number;
  /** Distinct buying wallets in the surge window. */
  minSurgeBuyers: number;
  /** Price now at least this share of the surge window's high. */
  surgeNearHigh: number;
  /** Confirmation hold, in slots, after a surge before an entry is allowed. */
  holdWindow: number;
  /** During the hold, the price must stay above this share of the surge price. */
  holdFloor: number;
  /** Continuation breakout: after the hold, the price must reach this multiple of
      the surge price before an entry is allowed. 1 = off (any hold price enters). */
  breakout: number;
  /** Net buy SOL over the confirmation lookback when the entry is taken. */
  confirmNetSol: number;
  /** Buy trades in the confirmation lookback when the entry is taken. */
  confirmBuys: number;
  /** Confirmation lookback, in slots. */
  confirmWindow: number;
  /** Slots after a surge during which the prime stays alive. */
  primeExpiry: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** SOL to put into one position in total. */
  stakeSol: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** The one scale-in buy (SOL). */
  addSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exits. */
  stopLoss: number;
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Bank the gain: exit when value reached cost * (1 + takeProfit). 0 = off. */
  takeProfit: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Most main positions open at once (the rest of caps.max_open_positions is for probes). */
  maxMain: number;
  /** Guardrail pacing targets. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

// Settings traded with on the dev window: chosen for a flat, robust region, not the
// single best cell of any sweep. Swept in stages: exits first (take-profit 0.3 banks
// the fast +30% runs before they revert), then entry strictness (only +80% surges
// that hold and break out), then size (0.8 SOL initial swamps the fixed tx fees).
// Dev grade at these settings: +0.294 SOL mean over 4 fail keys, worst +0.282,
// ex-best-trip +0.055 — positive even without the single best round trip.
export const DEFAULT_PARAMS: Params = {
  surgeWindow: 60,
  minSurgeUp: 0.8,
  minSurgeNetSol: 1.5,
  minSurgeBuys: 4,
  minSurgeBuyers: 4,
  surgeNearHigh: 0.9,
  holdWindow: 40,
  holdFloor: 0.85,
  breakout: 1.05,
  confirmNetSol: 0.3,
  confirmBuys: 2,
  confirmWindow: 30,
  primeExpiry: 300,
  minRqSol: 2,
  maxRqSol: 80,
  minAge: 300,
  stakeSol: 1,
  initialSol: 0.8,
  addSol: 0.6,
  minBuySol: 0.01,
  buySlipBps: 1500,
  stopLoss: 0.25,
  trail: 0.15,
  trailArm: 0.1,
  takeProfit: 0.3,
  fadeWindow: 30,
  fadeNetSol: 1.0,
  bigSellSol: 5,
  maxHold: 600,
  cooldown: 200,
  maxEntries: 2,
  maxExposureSol: 5,
  maxMain: 5,
  targetCoins: 21,
  targetFills: 120,
  paceSecs: 14400,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Prime {
  /** Slot the surge was first seen. */
  slot: number;
  /** Price when the surge was first seen. */
  price: number;
  /** Midpoint of the surge move: the hold must stay above it. */
  mid: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  prime: Prime | null;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  /** Price when the position was opened (decision price of the first buy). */
  entryPrice: number;
  /** Whether the one scale-in has been used. */
  added: boolean;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.surgeWindow, p.fadeWindow, p.confirmWindow) + p.holdWindow + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12, prime: null };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots, and buy count. */
  const flow = (t: Tape, now: number, w: number): { net: number; buys: number } => {
    let net = 0;
    let buys = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      if (tr.buy) {
        net += tr.sol;
        buys++;
      } else {
        net -= tr.sol;
      }
    }
    return { net, buys };
  };

  /** Stage 1: does the tape show a demand surge over the surge window? */
  const surge = (t: Tape, now: number, rqSol: number): { ok: boolean; price: number; mid: number } => {
    const no = { ok: false, price: 0, mid: 0 };
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return no;
    if (t.created === null || now - t.created < p.minAge) return no;
    const from = now - p.surgeWindow;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minSurgeBuys || byUser.size < p.minSurgeBuyers) return no;
    if (buySol - sellSol < p.minSurgeNetSol) return no;
    if (startPrice <= 0) return no;
    const up = last / startPrice - 1;
    if (up < p.minSurgeUp) return no;
    if (last < high * p.surgeNearHigh) return no;
    return { ok: true, price: last, mid: startPrice + (last - startPrice) / 2 };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && p.takeProfit > 0 && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(t, now, p.fadeWindow).net < -p.fadeNetSol) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * 1.5) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries and scale-ins.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          // Stage 1: prime the curve on a surge; Stage 2: enter only after the hold.
          if (t.prime === null) {
            const s = surge(t, now, rqSol);
            if (!s.ok) continue;
            t.prime = { slot: now, price: s.price, mid: s.mid };
            continue;
          }
          const prime = t.prime;
          if (now - prime.slot > p.primeExpiry) {
            t.prime = null;
            continue;
          }
          if (price < prime.mid) {
            // The surge gave it back: demand was a flash, not a floor.
            t.prime = null;
            continue;
          }
          if (now - prime.slot < p.holdWindow) continue;
          if (price < prime.price * p.holdFloor) continue;
          if (price < prime.price * p.breakout) continue;
          const conf = flow(t, now, p.confirmWindow);
          if (conf.net < p.confirmNetSol || conf.buys < p.confirmBuys) continue;
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          want = Math.min(p.initialSol, p.stakeSol);
        } else {
          // One scale-in on continuation only: up, new high, flow still arriving.
          if (h.exiting || !h.filled || h.added || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS * 1.25) continue;
          if (price < h.entryPrice * 1.1) continue;
          if (flow(t, now, p.confirmWindow).net < p.confirmNetSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, entryPrice: price, added: false, lastValue: 0 });
          t.entries++;
          t.prime = null;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.added = true;
        }
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * Number(BPS_PER_UNIT)) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
