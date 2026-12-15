// Pump.fun 6H paper sprint bot: deterministic momentum scalper for agent-fun/replay/v2.
//
// Protocol: the harness sends one JSON line per message on stdin: a hello (capital, caps,
// fees, latency), then a batch per slot that carries universe events (CreateEvent /
// TradeEvent / CompleteEvent records, marks, fills, the account), then done. The bot
// answers every batch with exactly one reply line echoing the batch seq, holding its
// orders for that slot. stdout carries replies only; diagnostics go to stderr.
//
// Strategy in one paragraph: buy the dip on coins that have already proven traction.
// A first version chased momentum (buy-dominated flow plus a rising price) and lost
// about 1.4 SOL on the dev window over 218 round trips: by the time flow and price
// confirm, the burst is priced in and the round-trip fees do the rest. What held up
// in local grading is mean reversion: a liquid coin (real SOL reserve at least
// 6 SOL) whose price sits 20-55% below its high of the last 3,000 slots, with flow
// already stabilising (buyers back over the last 400 slots, many distinct buyers, no
// single wallet dominating, no recent creator sell), bought for a modest bounce and
// sold into it: take-profit +15%, a trailing stop arming at +10%, a hard stop-loss,
// a flow-reversal exit and a time stop. Position size is the harness cap itself (1%
// of the mint's real reserve, at most 0.85 SOL): with 10 SOL capital, five position
// slots and that cap, capital is never the binding constraint, so a positive-edge
// signal should be taken at full size. If round trips fall behind the pace the
// guardrail needs (20 coins), entry thresholds relax progressively.
//
// Determinism: no clock, no environment, no randomness; ties break on the mint string.

const SOL = 1_000_000_000;

// ---- tunable parameters (v2, dip entry; tuned on the dev window, kept mid-range
// where neighbouring values scored alike so the final window is not a coin flip) ----
const P = {
  minRealSol: 6, // liquidity floor: the coin proved traction and the cap is meaningful
  maxRealSol: 78, // near completion the curve is about to close; leave the last leg
  minTrades: 15,
  flowWindowSlots: 400, // buy/sell flow lookback
  minBuyShare: 0.55, // buyers back: buy SOL share of flow in the window
  minNetFlowSol: 0.5, // net buy SOL in the window
  minUniqueBuyers: 8, // distinct buyers in the window
  maxSingleBuyerShare: 0.4, // one wallet dominating buys = bundled pattern, skip
  dipWindowSlots: 3_000, // the high the dip is measured from (~20 minutes)
  dipMin: 0.2, // at least 20% below that high...
  dipMax: 0.55, // ...but not more than 55%: deeper is a rug, not a dip
  momWindowSlots: 250, // stabilisation check lookback
  minMomentum: -0.05, // price no longer falling fast over the lookback
  chaseWindowSlots: 25,
  maxChase: 0.3, // +30% in the last 25 slots: the bounce already happened, skip
  maxAgeSlots: 60_000, // ignore stale coins
  maxEntriesPerMint: 3,
  reentryCooldownSlots: 2_500,
  maxBuySol: 0.85,
  buySlippageBps: 1_200,
  takeProfit: 0.15, // +15% vs entry price: sell all, the bounce is the trade
  trailArm: 0.1, // trailing stop arms at +10% peak
  trailDrop: 0.08, // ...and fires 8% below the peak price
  stopLoss: -0.13,
  maxHoldSlots: 6_000, // ~40 minutes
  staleSlots: 1_500, // no trade for this long and not winning: leave
  reversalTrades: 15, // last N trades mostly sells: leave
  reversalSellShare: 0.72,
};

interface TradeRec {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}
interface PriceRec {
  slot: number;
  price: number;
  real: number;
}
interface MintState {
  mint: string;
  createdSlot: number | null;
  creator: string;
  price: number; // virtual quote / virtual token, lamports per token unit
  realSol: number;
  trades: number;
  lastTradeSlot: number;
  complete: boolean;
  hist: PriceRec[];
  recent: TradeRec[];
  entries: number;
  lastExitSlot: number;
  creatorSoldSlot: number;
}
interface HeldInfo {
  entrySlot: number;
  entryPrice: number; // lamports per token unit, fees included
  peakPrice: number;
  buyLamports: number;
}

const mints = new Map<string, MintState>();
const held = new Map<string, HeldInfo>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const sellRetryAfter = new Map<string, number>();
const soldMints = new Set<string>();
let caps = { maxOpen: 5, maxOrders: 16, maxOrderBps: 100 };
let txFeeLamports = 105_000;
let orderSeq = 0;
let firstSlot = -1;

function mintState(mint: string, slot: number): MintState {
  let m = mints.get(mint);
  if (!m) {
    m = {
      mint,
      createdSlot: null,
      creator: '',
      price: 0,
      realSol: 0,
      trades: 0,
      lastTradeSlot: slot,
      complete: false,
      hist: [],
      recent: [],
      entries: 0,
      lastExitSlot: -1_000_000,
      creatorSoldSlot: -1_000_000,
    };
    mints.set(mint, m);
  }
  return m;
}

function priceAtOrBefore(m: MintState, slot: number): number {
  // hist is append-only in slot order; scan from the end (windows are short).
  for (let i = m.hist.length - 1; i >= 0; i--) {
    if (m.hist[i].slot <= slot) return m.hist[i].price;
  }
  return m.hist.length ? m.hist[0].price : 0;
}

interface Signal {
  mint: string;
  score: number;
  amountLamports: number;
}

// Relaxation 0..1: how far behind the 20-round-trip pace we are. The final window is
// 6 hours (~54k slots); pace is judged against that, capped so dev-length windows do
// not relax just for running long.
function relaxation(slot: number): number {
  if (firstSlot < 0) return 0;
  const elapsed = Math.min(slot - firstSlot, 54_000);
  const expected = (elapsed / 54_000) * 22;
  const behind = expected - soldMints.size;
  if (behind <= 0) return 0;
  return Math.min(1, behind / 8);
}

// Entry works by waiting for a proven coin to overshoot downward, then buying only once broad buyer flow shows the fall is exhausting rather than chasing the first burst.
function evaluate(m: MintState, slot: number, relax: number): Signal | null {
  if (m.complete || m.price <= 0) return null;
  if (held.has(m.mint) || pendingBuy.has(m.mint)) return null;
  if (m.entries >= P.maxEntriesPerMint) return null;
  if (slot - m.lastExitSlot < P.reentryCooldownSlots) return null;
  const minReal = P.minRealSol * (1 - 0.45 * relax);
  if (m.realSol < minReal || m.realSol > P.maxRealSol) return null;
  if (m.trades < P.minTrades) return null;
  if (m.createdSlot !== null && slot - m.createdSlot > P.maxAgeSlots) return null;
  if (slot - m.creatorSoldSlot < 1_000) return null; // creator dumping: stay away

  // Flow over the lookback window.
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Map<string, number>();
  for (let i = m.recent.length - 1; i >= 0; i--) {
    const t = m.recent[i];
    if (t.slot < slot - P.flowWindowSlots) break;
    if (t.isBuy) {
      buySol += t.sol;
      buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
    }
  }
  const flow = buySol + sellSol;
  if (flow <= 0) return null;
  const buyShare = buySol / flow;
  if (buyShare < P.minBuyShare - 0.1 * relax) return null;
  if (buySol - sellSol < P.minNetFlowSol * (1 - 0.6 * relax)) return null;
  if (buyers.size < Math.max(4, P.minUniqueBuyers - Math.round(4 * relax))) return null;
  let topBuyer = 0;
  for (const v of buyers.values()) if (v > topBuyer) topBuyer = v;
  if (buySol > 0 && topBuyer / buySol > P.maxSingleBuyerShare) return null;

  // The dip: price well below its recent high, but no longer in free fall, and the
  // bounce has not already happened in the last few slots.
  let high = 0;
  for (let i = m.hist.length - 1; i >= 0; i--) {
    if (m.hist[i].slot < slot - P.dipWindowSlots) break;
    if (m.hist[i].price > high) high = m.hist[i].price;
  }
  if (high <= 0) return null;
  const dip = 1 - m.price / high;
  if (dip < P.dipMin * (1 - 0.4 * relax) || dip > P.dipMax) return null;
  const past = priceAtOrBefore(m, slot - P.momWindowSlots);
  if (past <= 0) return null;
  const momentum = m.price / past - 1;
  if (momentum < P.minMomentum - 0.1 * relax) return null;
  const chasePast = priceAtOrBefore(m, slot - P.chaseWindowSlots);
  if (chasePast > 0 && m.price / chasePast - 1 > P.maxChase) return null;

  // Size: the harness cap (maxOrderBps of real reserve), trimmed a touch so a small
  // reserve move in the latency does not reject it, capped at maxBuySol.
  const capLamports = Math.floor((m.realSol * SOL * caps.maxOrderBps) / 10_000);
  const amount = Math.min(Math.floor(capLamports * 0.98), Math.floor(P.maxBuySol * SOL));
  if (amount < 12_000_000) return null; // below the 0.01 SOL round-trip guardrail

  const score =
    dip + (buyShare - 0.5) * 2 + Math.min(buySol - sellSol, 10) / 10 + Math.min(m.realSol, 40) / 80;
  return { mint: m.mint, score, amountLamports: amount };
}

function exitReason(m: MintState, h: HeldInfo, slot: number): string | null {
  if (m.complete || m.price <= 0 || h.entryPrice <= 0) return null;
  if (m.price > h.peakPrice) h.peakPrice = m.price;
  const pnl = m.price / h.entryPrice - 1;
  const peakPnl = h.peakPrice / h.entryPrice - 1;
  if (pnl >= P.takeProfit) return 'take-profit';
  if (peakPnl >= P.trailArm && m.price / h.peakPrice - 1 <= -P.trailDrop) return 'trailing-stop';
  if (pnl <= P.stopLoss) return 'stop-loss';
  if (slot - h.entrySlot >= P.maxHoldSlots) return 'time-stop';
  if (slot - m.lastTradeSlot >= P.staleSlots && pnl < 0.05) return 'stale';
  if (m.realSol < 1.2) return 'liquidity-gone';
  // Flow reversal: the last trades are mostly sells.
  const tail = m.recent.slice(-P.reversalTrades);
  if (tail.length >= 10 && slot - h.entrySlot > 100) {
    let b = 0;
    let s = 0;
    for (const t of tail) {
      if (t.isBuy) b += t.sol;
      else s += t.sol;
    }
    if (b + s > 0 && s / (b + s) >= P.reversalSellShare && pnl > -0.06) return 'flow-reversal';
  }
  return null;
}

type Order =
  | { side: 'buy'; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

function onBatch(batch: any): Order[] {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: Order[] = [];

  // Fills: clear pending, record entries/exits.
  for (const f of batch.fills ?? []) {
    if (f.side === 'buy') pendingBuy.delete(f.mint);
    else pendingSell.delete(f.mint);
    if (f.status === 'filled' && f.side === 'buy') {
      const tokens = Number(f.token_amount);
      const quote = Number(f.quote_lamports);
      const m = mints.get(f.mint);
      held.set(f.mint, {
        entrySlot: f.slot,
        entryPrice: tokens > 0 ? quote / tokens : (m?.price ?? 0),
        peakPrice: m?.price ?? 0,
        buyLamports: quote,
      });
    }
    if (f.status === 'filled' && f.side === 'sell') {
      if (held.delete(f.mint)) {
        soldMints.add(f.mint);
        const m = mints.get(f.mint);
        if (m) m.lastExitSlot = slot;
      }
    }
    if (f.status !== 'filled' && f.side === 'sell') {
      sellRetryAfter.set(f.mint, slot + 25); // failed/rejected sell: brief pause, then retry
    }
  }

  // Marks refresh reserves for held/pending mints even without an event this slot.
  for (const mark of batch.marks ?? []) {
    const m = mintState(mark.mint, mark.slot);
    const vt = Number(mark.virtual_token_reserves);
    const vq = Number(mark.virtual_quote_reserves);
    if (vt > 0) m.price = vq / vt;
    m.realSol = Number(mark.real_quote_reserves) / SOL;
  }

  // Events update curve state and flow history; collect mints to evaluate for entry.
  const touched = new Set<string>();
  for (const e of batch.events ?? []) {
    const m = mintState(e.mint, e.slot);
    if (e.event === 'CreateEvent') {
      m.createdSlot = e.slot;
      m.creator = e.creator ?? '';
      const vt = Number(e.virtual_token_reserves);
      const vq = Number(e.virtual_quote_reserves);
      if (vt > 0) m.price = vq / vt;
      m.realSol = 0;
      m.hist.push({ slot: e.slot, price: m.price, real: 0 });
    } else if (e.event === 'TradeEvent') {
      const vt = Number(e.virtual_token_reserves);
      const vq = Number(e.virtual_quote_reserves);
      if (vt > 0) m.price = vq / vt;
      m.realSol = Number(e.real_quote_reserves) / SOL;
      m.trades += 1;
      m.lastTradeSlot = e.slot;
      const sol = Number(e.quote_amount ?? e.sol_amount) / SOL;
      m.recent.push({ slot: e.slot, isBuy: !!e.is_buy, sol, user: e.user });
      if (m.recent.length > 600) m.recent.splice(0, m.recent.length - 600);
      m.hist.push({ slot: e.slot, price: m.price, real: m.realSol });
      if (m.hist.length > 1200) m.hist.splice(0, m.hist.length - 1200);
      if (!e.is_buy && m.creator && e.user === m.creator) m.creatorSoldSlot = e.slot;
      touched.add(e.mint);
    } else if (e.event === 'CompleteEvent') {
      m.complete = true;
    }
  }

  // Account truth: positions and cash after fills.
  const positions = new Map<string, bigint>();
  for (const p of batch.account?.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) positions.set(p.mint, tokens);
  }
  for (const mint of [...held.keys()]) {
    if (!positions.has(mint) && !pendingSell.has(mint)) held.delete(mint);
  }
  let freeCash = Number(batch.account?.cash_lamports ?? 0);
  // Pending buys are not deducted from cash yet; reserve them plus their tx fees.
  // (Approximation: pending buy amounts are tracked via entries sizing below.)

  // Exits first: freeing a slot matters more than a new entry this batch.
  for (const [mint, tokens] of positions) {
    if (orders.length >= caps.maxOrders) break;
    if (pendingSell.has(mint)) continue;
    if (slot < (sellRetryAfter.get(mint) ?? 0)) continue;
    const m = mints.get(mint);
    const h = held.get(mint);
    if (!m || !h) continue;
    if (exitReason(m, h, slot)) {
      orders.push({
        side: 'sell',
        client_id: `s${++orderSeq}`,
        mint,
        token_amount: tokens.toString(),
        max_slippage_bps: 10_000, // an exit refused for slippage is worse than a bad fill
      });
      pendingSell.add(mint);
      freeCash -= txFeeLamports;
    }
  }

  // Entries: rank this batch's touched mints by signal score.
  const committed = new Set<string>([...positions.keys(), ...pendingBuy]);
  let slotsFree = caps.maxOpen - committed.size;
  if (slotsFree > 0 && orders.length < caps.maxOrders) {
    const relax = relaxation(slot);
    const signals: Signal[] = [];
    for (const mint of touched) {
      const m = mints.get(mint);
      if (!m) continue;
      const sig = evaluate(m, slot, relax);
      if (sig) signals.push(sig);
    }
    signals.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const sig of signals) {
      if (slotsFree <= 0 || orders.length >= caps.maxOrders) break;
      if (freeCash < sig.amountLamports + txFeeLamports) continue;
      orders.push({
        side: 'buy',
        client_id: `b${++orderSeq}`,
        mint: sig.mint,
        quote_lamports: String(sig.amountLamports),
        max_slippage_bps: P.buySlippageBps,
      });
      pendingBuy.add(sig.mint);
      const m = mints.get(sig.mint);
      if (m) m.entries += 1;
      freeCash -= sig.amountLamports + txFeeLamports;
      slotsFree -= 1;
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
        caps = {
          maxOpen: msg.caps.max_open_positions,
          maxOrders: msg.caps.max_orders_per_batch,
          maxOrderBps: msg.caps.max_order_bps_of_real_reserve,
        };
        txFeeLamports = Number(msg.fees.base_fee_lamports) + Number(msg.fees.priority_fee_lamports);
      } else if (msg.type === 'batch') {
        const orders = onBatch(msg);
        process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
