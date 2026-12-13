// Surge Ledger — a pump.fun paper-trading bot for agent-fun/replay/v2.
//
// Idea: pump.fun coins are mostly noise that bleeds to zero, with a thin tail
// of coins that catch real, broad buying and run many multiples before they
// graduate or die. Chasing every mover pays the curve fee twice for exit
// liquidity, so this bot trades rarely and only on confirmed traction:
//   1. Selective momentum entry: a young coin with real depth in the curve,
//      price rising over short and medium windows, and heavy buy flow from
//      many distinct buyers — one strict 0.30 SOL ticket per coin, ever,
//      with a tight slippage cap so runaway fills are refused, not chased.
//   2. Cuts losers fast (hard stop, time stop, flow-flip exit) and lets
//      winners run behind a trailing stop, taking staged partial profits so
//      a round trip back to zero cannot erase a moonshot.
//   3. Pyramids into positions already up strongly, because the order cap
//      (1% of real reserves per batch) makes the first ticket small.
// A tiny probe program guarantees the 20-coin round-trip guardrail even if
// the momentum engine has a quiet window. Everything is deterministic: no
// randomness, no clock, ties broken by mint address.

const LAMPORTS = 1_000_000_000;
const SLOT_PER_MIN = 150; // Solana targets ~400ms slots.

interface FlowTick { slot: number; buy: boolean; sol: number; user: string }
interface PriceTick { slot: number; price: number; realSol: number }

interface Coin {
  mint: string;
  createdSlot: number | null;
  createdTime: number;
  firstSlot: number;
  lastSlot: number;
  virtualSol: number;
  virtualTok: number;
  realSol: number;
  complete: boolean;
  trades: number;
  hist: PriceTick[];
  flow: FlowTick[];
}

interface HoldingMeta {
  entrySlot: number;
  entryTime: number;
  peakRatio: number;
  adds: number;
  stage1: boolean;
  stage2: boolean;
  probe: boolean;
}

interface Pending { side: string; mint: string; slot: number; probe: boolean }

const coins = new Map<string, Coin>();
const meta = new Map<string, HoldingMeta>();
const pending = new Map<string, Pending>();
const boughtMints = new Set<string>();
const soldMints = new Set<string>();
const cooldownUntil = new Map<string, number>();

let startSlot = -1;
let nowTime = 0; // unix seconds, from event timestamps (slots run ~4.7/s here)
let cashSol = 10;
let peakEquity = 10;
let orderSeq = 0;
let maxOpen = 5;
let maxOrderBps = 100;
let maxOrdersPerBatch = 16;

function priceOf(c: Coin): number {
  return c.virtualTok > 0 ? c.virtualSol / c.virtualTok : 0;
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, createdSlot: null, createdTime: 0, firstSlot: slot, lastSlot: slot,
      virtualSol: 0, virtualTok: 0, realSol: 0, complete: false,
      trades: 0, hist: [], flow: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function notePrice(c: Coin, slot: number): void {
  const p = priceOf(c);
  if (p <= 0) return;
  const last = c.hist[c.hist.length - 1];
  if (!last || slot - last.slot >= 8 || Math.abs(p / last.price - 1) > 0.03) {
    c.hist.push({ slot, price: p, realSol: c.realSol });
  } else {
    last.price = p;
    last.realSol = c.realSol;
  }
  while (c.hist.length > 2 && c.hist[0].slot < slot - 9000) c.hist.shift();
  while (c.flow.length > 0 && c.flow[0].slot < slot - 1800) c.flow.shift();
}

// Price change versus the tick closest to `window` slots ago (or the oldest
// tick we have, if the coin is younger than the window).
function changeOver(c: Coin, slot: number, window: number): number | null {
  const now = priceOf(c);
  if (now <= 0 || c.hist.length === 0) return null;
  const target = slot - window;
  let ref = c.hist[0];
  for (const t of c.hist) {
    if (t.slot <= target) ref = t;
    else break;
  }
  if (slot - ref.slot < Math.min(window, 40)) return null;
  return now / ref.price - 1;
}

interface FlowStats {
  buySol: number; sellSol: number; buys: number; sells: number;
  buyers: number; biggestBuyShare: number;
}

function flowStats(c: Coin, slot: number, window: number): FlowStats {
  let buySol = 0, sellSol = 0, buys = 0, sells = 0, biggest = 0;
  const buyers = new Set<string>();
  for (let i = c.flow.length - 1; i >= 0; i--) {
    const f = c.flow[i];
    if (f.slot < slot - window) break;
    if (f.buy) {
      buySol += f.sol; buys++;
      buyers.add(f.user);
      if (f.sol > biggest) biggest = f.sol;
    } else {
      sellSol += f.sol; sells++;
    }
  }
  return {
    buySol, sellSol, buys, sells, buyers: buyers.size,
    biggestBuyShare: buySol > 0 ? biggest / buySol : 1,
  };
}

// What selling `tokens` would roughly return, in SOL, after curve impact and
// the ~1.25% protocol+creator fee. Constant-product approximation.
function sellValueSol(c: Coin, tokens: number): number {
  if (tokens <= 0 || c.virtualTok <= 0) return 0;
  const gross = (c.virtualSol * tokens) / (c.virtualTok + tokens);
  return Math.min(gross, c.realSol + gross * 0.2) * 0.9875;
}

function roundTrips(): number {
  let n = 0;
  for (const m of boughtMints) if (soldMints.has(m)) n++;
  return n;
}

function applyEvent(e: any, touched: Set<string>): void {
  const slot = e.slot as number;
  const ts = Number(e.block_time ?? e.timestamp ?? 0);
  if (ts > nowTime) nowTime = ts;
  if (e.event === 'CreateEvent') {
    const c = getCoin(e.mint, slot);
    c.createdSlot = slot;
    c.createdTime = ts;
    c.virtualSol = Number(BigInt(e.virtual_sol_reserves)) / LAMPORTS;
    c.virtualTok = Number(BigInt(e.virtual_token_reserves));
    c.realSol = 0;
    c.lastSlot = slot;
    notePrice(c, slot);
    touched.add(e.mint);
  } else if (e.event === 'TradeEvent') {
    const c = getCoin(e.mint, slot);
    c.virtualSol = Number(BigInt(e.virtual_sol_reserves)) / LAMPORTS;
    c.virtualTok = Number(BigInt(e.virtual_token_reserves));
    c.realSol = Number(BigInt(e.real_sol_reserves)) / LAMPORTS;
    c.lastSlot = slot;
    c.trades++;
    c.flow.push({
      slot, buy: !!e.is_buy,
      sol: Number(BigInt(e.sol_amount)) / LAMPORTS,
      user: String(e.user),
    });
    if (c.flow.length > 4000) c.flow.splice(0, c.flow.length - 4000);
    notePrice(c, slot);
    touched.add(e.mint);
  } else if (e.event === 'CompleteEvent') {
    const c = getCoin(e.mint, slot);
    c.complete = true;
    c.lastSlot = slot;
  }
}

function applyMark(m: any): void {
  const c = getCoin(m.mint, m.slot);
  c.virtualSol = Number(BigInt(m.virtual_quote_reserves)) / LAMPORTS;
  c.virtualTok = Number(BigInt(m.virtual_token_reserves));
  c.realSol = Number(BigInt(m.real_quote_reserves)) / LAMPORTS;
  c.lastSlot = Math.max(c.lastSlot, m.slot);
  notePrice(c, m.slot);
}

// Score a coin as a fresh entry. Returns null when any hard filter fails.
// The edge is early, not late: by the time a coin has printed a big five
// minute candle it is mostly exit liquidity for earlier buyers. So enter
// young coins that already show broad traction (real reserves building,
// many distinct buyers, buy flow dominating) while the price is still
// within a few multiples of creation, then let the trailing stop decide.
function entryScore(c: Coin, slot: number): number | null {
  if (c.complete || c.realSol < 8 || c.realSol > 62) return null;
  const ageMin = c.createdTime > 0 && nowTime > 0
    ? (nowTime - c.createdTime) / 60 : null;
  if (ageMin !== null && ageMin > 35) return null;        // stale coin
  if (ageMin === null && c.realSol < 18) return null;
  if (c.trades < 25) return null;

  const first = c.hist[0];
  const now = priceOf(c);
  if (!first || now <= 0) return null;
  const mult = now / first.price;
  if (ageMin !== null && mult > 6) return null;           // already ran

  const fast = changeOver(c, slot, SLOT_PER_MIN);
  const slow = changeOver(c, slot, 5 * SLOT_PER_MIN);
  if (fast === null || slow === null) return null;
  if (fast < 0.04 || fast > 0.55) return null;
  if (slow < 0.25) return null;

  const flow = flowStats(c, slot, 2 * SLOT_PER_MIN);
  const total = flow.buySol + flow.sellSol;
  if (flow.buySol < 6.0) return null;
  const buyShare = total > 0 ? flow.buySol / total : 0;
  if (buyShare < 0.82) return null;
  if (flow.buyers < 16) return null;
  if (flow.biggestBuyShare > 0.55) return null;          // not a single bundle

  let score = 0;
  score += Math.min(flow.buyers, 30) * 0.06;
  score += Math.min(flow.buySol, 10) * 0.09;
  score += (buyShare - 0.5) * 1.6;
  score += Math.min(c.realSol, 20) * 0.03;
  if (ageMin !== null) score += Math.max(0, 10 - ageMin) * 0.04;
  if (mult > 3) score -= 0.3;
  score += Math.min(slow, 1.2) * 0.8;
  return score;
}

function decide(batch: any): any[] {
  const slot = batch.slot as number;
  if (startSlot < 0) startSlot = slot;
  const elapsed = slot - startSlot;
  const orders: any[] = [];

  const touched = new Set<string>();
  for (const e of batch.events) applyEvent(e, touched);
  for (const m of batch.marks) applyMark(m);

  for (const f of batch.fills) {
    const p = pending.get(f.client_id);
    pending.delete(f.client_id);
    if (f.status !== 'filled') continue;
    if (f.side === 'buy' && Number(BigInt(f.quote_lamports)) >= 10_000_000) {
      boughtMints.add(f.mint);
      if (!meta.has(f.mint)) {
        meta.set(f.mint, {
          entrySlot: slot, entryTime: nowTime, peakRatio: 1, adds: 0,
          stage1: false, stage2: false, probe: !!(p && p.probe),
        });
      }
    }
    if (f.side === 'sell') soldMints.add(f.mint);
  }

  cashSol = Number(BigInt(batch.account.cash_lamports)) / LAMPORTS;
  const positions: any[] = batch.account.positions.filter(
    (p: any) => BigInt(p.token_amount) > 0n,
  );
  const held = new Set<string>(positions.map((p: any) => p.mint));
  for (const mint of [...meta.keys()]) {
    if (!held.has(mint) && ![...pending.values()].some((p) => p.mint === mint)) {
      meta.delete(mint);
    }
  }

  let equity = cashSol;
  for (const p of positions) {
    const c = coins.get(p.mint);
    if (c) equity += sellValueSol(c, Number(BigInt(p.token_amount)));
  }
  if (equity > peakEquity) peakEquity = equity;

  const pendingBuys = [...pending.values()].filter((p) => p.side === 'buy');
  const pendingSellMints = new Set(
    [...pending.values()].filter((p) => p.side === 'sell').map((p) => p.mint),
  );
  let committed = new Set([...held, ...pendingBuys.map((p) => p.mint)]).size;
  let freeCash = cashSol;
  for (const p of pending.values()) freeCash -= 0.0002;
  // (pending buy amounts were already reserved when sent; cash here is the
  // settled figure, so keep a buffer below.)

  const send = (o: any, probe = false): boolean => {
    if (orders.length >= Math.min(maxOrdersPerBatch, 10)) return false;
    o.client_id = `o${++orderSeq}`;
    orders.push(o);
    pending.set(o.client_id, { side: o.side, mint: o.mint, slot, probe });
    return true;
  };
  const sellAll = (p: any): void => {
    if (pendingSellMints.has(p.mint)) return;
    if (send({
      side: 'sell', mint: p.mint,
      token_amount: String(p.token_amount), max_slippage_bps: 2500,
    })) {
      pendingSellMints.add(p.mint);
      cooldownUntil.set(p.mint, slot + 6 * SLOT_PER_MIN);
    }
  };

  // ---- exits first: freeing a slot matters more than a new entry ----
  for (const p of positions) {
    const c = coins.get(p.mint);
    const m = meta.get(p.mint) ?? {
      entrySlot: slot, entryTime: nowTime, peakRatio: 1, adds: 0, stage1: false, stage2: false, probe: false,
    };
    meta.set(p.mint, m);
    if (m.probe) { sellAll(p); continue; }
    if (!c || c.complete) continue; // harness closes completed curves itself
    const tokens = Number(BigInt(p.token_amount));
    const cost = Number(BigInt(p.cost_lamports)) / LAMPORTS;
    if (cost <= 0) continue;
    const ratio = sellValueSol(c, tokens) / cost;
    if (ratio > m.peakRatio) m.peakRatio = ratio;
    const heldSlots = slot - m.entrySlot;
    const heldMin = m.entryTime > 0 && nowTime > 0
      ? (nowTime - m.entryTime) / 60 : heldSlots / SLOT_PER_MIN;

    if (ratio <= 0.88) { sellAll(p); continue; }                    // hard stop
    if (m.peakRatio >= 2.6 && ratio <= m.peakRatio * 0.65) { sellAll(p); continue; }
    if (m.peakRatio >= 1.6 && ratio <= m.peakRatio * 0.78) { sellAll(p); continue; }
    if (m.peakRatio >= 1.18 && ratio <= m.peakRatio * 0.86) { sellAll(p); continue; }
    if (heldMin > 10 && ratio < 1.10) { sellAll(p); continue; }
    if (heldMin > 45 && ratio < 2.0) { sellAll(p); continue; }

    const flow = flowStats(c, slot, SLOT_PER_MIN);
    const flowTotal = flow.buySol + flow.sellSol;
    if (heldSlots > SLOT_PER_MIN && flowTotal > 0.8 &&
        flow.sellSol / flowTotal > 0.68 && ratio < m.peakRatio * 0.88) {
      sellAll(p); continue;                                          // flow flip
    }

    // Staged partial profits: bank some, keep a runner.
    if (!pendingSellMints.has(p.mint)) {
      if (!m.stage1 && ratio >= 1.9) {
        m.stage1 = true;
        const part = (BigInt(p.token_amount) * 35n) / 100n;
        if (part > 0n && send({
          side: 'sell', mint: p.mint,
          token_amount: part.toString(), max_slippage_bps: 2000,
        })) pendingSellMints.add(p.mint);
      } else if (!m.stage2 && ratio >= 3.4) {
        m.stage2 = true;
        const part = (BigInt(p.token_amount) * 35n) / 100n;
        if (part > 0n && send({
          side: 'sell', mint: p.mint,
          token_amount: part.toString(), max_slippage_bps: 2000,
        })) pendingSellMints.add(p.mint);
      }
    }
  }

  // ---- pyramid into winners whose flow is still strong ----
  for (const p of positions) {
    const m = meta.get(p.mint);
    const c = coins.get(p.mint);
    if (!m || !c || m.probe || c.complete || m.adds >= 3) continue;
    if (slot - m.entrySlot < SLOT_PER_MIN) continue;
    if (pendingBuys.some((b) => b.mint === p.mint)) continue;
    const cost = Number(BigInt(p.cost_lamports)) / LAMPORTS;
    const ratio = cost > 0
      ? sellValueSol(c, Number(BigInt(p.token_amount))) / cost : 0;
    if (ratio < 1.35) continue;
    const cap = (c.realSol * maxOrderBps) / 10_000;
    const stake = Math.min(0.45, cap * 0.92);
    if (stake < 0.05 || stake > freeCash - 0.4) continue;
    if (send({
      side: 'buy', mint: p.mint,
      quote_lamports: String(Math.floor(stake * LAMPORTS)),
      max_slippage_bps: 500,
    })) {
      m.adds++;
      freeCash -= stake;
    }
  }

  // ---- fresh entries, best score first ----
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  let stakeScale = 1;
  if (equity < 8.5 || drawdown > 0.30) stakeScale = 0.5;
  if (equity > 13) stakeScale = 0.75; // protect a good day, keep pressing
  const tradingHalted = equity < 7.0;

  if (!tradingHalted && committed < maxOpen) {
    const candidates: { c: Coin; score: number }[] = [];
    for (const mint of touched) {
      if (held.has(mint) || boughtMints.has(mint)) continue; // one ticket per coin
      if (pendingBuys.some((b) => b.mint === mint)) continue;
      if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
      const c = coins.get(mint);
      if (!c) continue;
      const score = entryScore(c, slot);
      if (score !== null && score >= 1.9) candidates.push({ c, score });
    }
    candidates.sort((a, b) =>
      b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
    for (const { c, score } of candidates) {
      if (committed >= maxOpen) break;
      const cap = (c.realSol * maxOrderBps) / 10_000;
      let stake = 0.30 * stakeScale;
      stake = Math.min(stake, cap * 0.92);
      if (stake < 0.08 || stake > freeCash - 0.4) continue;
      if (send({
        side: 'buy', mint: c.mint,
        quote_lamports: String(Math.floor(stake * LAMPORTS)),
        max_slippage_bps: 350,
      })) {
        committed++;
        freeCash -= stake;
      }
    }
  }

  // ---- guardrail probes: 20 round trips of >= 0.01 SOL ----
  const probeInFlight = [...pending.values()].some((p) => p.probe) ||
    positions.some((p: any) => meta.get(p.mint)?.probe);
  const done = roundTrips();
  const paceNeeded = Math.ceil((20 * elapsed) / 42_000);
  const behindPace = elapsed > 12_000 && done < Math.min(paceNeeded, 20);
  const finalPush = elapsed > 38_000 && done < 20;
  if ((behindPace || finalPush) && !probeInFlight && committed < maxOpen &&
      freeCash > 0.3) {
    let best: Coin | null = null;
    for (const c of coins.values()) {
      if (c.complete || held.has(c.mint) || boughtMints.has(c.mint)) continue;
      if (slot - c.lastSlot > 4 * SLOT_PER_MIN) continue;
      if (c.realSol < 18 || c.realSol > 82) continue;
      if (!best || c.realSol > best.realSol) best = c;
    }
    if (best) {
      const stake = 0.021;
      if (send({
        side: 'buy', mint: best.mint,
        quote_lamports: String(Math.floor(stake * LAMPORTS)),
        max_slippage_bps: 1500,
      }, true)) {
        committed++;
        freeCash -= stake;
      }
    }
  }

  // Prune dead coins so a long window cannot grow memory without bound.
  if (coins.size > 6000) {
    for (const [mint, c] of coins) {
      if (!held.has(mint) && slot - c.lastSlot > 20_000) coins.delete(mint);
    }
  }

  return orders;
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'hello') {
        cashSol = Number(BigInt(msg.capital.lamports)) / LAMPORTS;
        peakEquity = cashSol;
        maxOpen = msg.caps.max_open_positions;
        maxOrderBps = msg.caps.max_order_bps_of_real_reserve;
        maxOrdersPerBatch = msg.caps.max_orders_per_batch;
      } else if (msg.type === 'batch') {
        let orders: any[] = [];
        try {
          orders = decide(msg);
        } catch {
          orders = []; // never crash the run over one bad batch
        }
        process.stdout.write(
          JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n',
        );
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
