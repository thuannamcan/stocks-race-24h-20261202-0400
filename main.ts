// stocks-race-24h-20261202-0400 — regime-filtered Donchian breakout bot.
//
// Strategy (long only, 1-minute bars, four xStocks):
//   * Regime filter: only trade a symbol while its close is above its 240-bar
//     SMA and its 240-bar return is at least +0.5% (a real uptrend, not noise).
//   * Entry: a close above the 120-bar high (Donchian breakout) confirmed by
//     two consecutive closes above the 60-bar EMA, the second not lower than
//     the first. Scale in: a first tranche of 15% of equity, a second tranche
//     of 15% a few bars later on continuation, and a third 15% tranche only
//     once the position is already up 0.8% and making fresh 60-bar highs.
//   * Exits, staged so winners pay for the losers: sell 40% at +1%, 40% of
//     the rest at +2%, 50% of the rest at +3%, then trail the remainder 1%
//     below its peak (1.5% before any take-profit). Hard stop at -1.2%.
//     A position held 480 bars banks half its gain; the rest goes 120 bars
//     later. After any full exit the symbol must first close back below its
//     60-bar EMA (a reset) before a new breakout can re-enter it, so the bot
//     never chases a top it just sold.
//   * Hard caps: at most 50% of equity in one symbol, at most 100% invested,
//     buys sized from cash on hand, every order capped at 200 bps slippage
//     from the latest close.
//
// The bot speaks agent-fun/bars-replay/v1 directly: one JSON line in per
// batch (hello, then batch, then done), one reply per batch echoing its seq.
// It is fully deterministic: no clock, no randomness, no environment reads,
// no files. All state comes from the bars, fills and account the harness
// sends, in hello / batch / orders / bar order.

import { createInterface } from 'node:readline';

// ---- strategy parameters (chosen on the dev window, checked for robustness) ----
const FAST_LEN = 60; // fast EMA length, bars
const REGIME_LEN = 240; // slow SMA regime length, bars
const HORIZON = 240; // trend-return horizon, bars
const LOOKBACK = 120; // Donchian breakout lookback, bars
const TREND_MIN = 0.005; // minimum 240-bar return to enter
const SIZE_BPS = 3000; // full position target, bps of equity (tranches of half)
const TP1 = 0.01; // take-profit 1: +1.0%
const TP2 = 0.02; // take-profit 2: +2.0%
const TP3 = 0.03; // take-profit 3: +3.0%
const FRAC1 = 40; // TP1 sells 40% of the position
const FRAC2 = 40; // TP2 sells 40% of what is left
const FRAC3 = 50; // TP3 sells 50% of what is left
const STOP_LOSS = 0.012; // hard stop: -1.2% from average entry
const TRAIL = 0.01; // trailing stop once a take-profit has fired
const TRAIL0 = 0.015; // trailing stop before any take-profit
const MAX_HOLD = 480; // bars before the time exit banks half
const TIME2_LAG = 120; // bars after MAX_HOLD before the rest goes
const TIME_MIN_GAIN = 0.002; // time exit only banks a real gain
const COOLDOWN = 60; // bars to wait after a full exit
const PY_GAIN = 0.008; // third tranche needs +0.8% first
const PY_MIN_BARS = 10; // bars between tranches
const MAX_SLIPPAGE_BPS = 200; // orders never chase a gap
const MIN_BUY_UNITS = 5_000_000n; // $5 minimum buy notional

// ---- wire types (agent-fun/bars-replay/v1) ----
type BarMsg = {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
};
type FillMsg = {
  client_id: string;
  symbol: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected';
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
};
type AccountMsg = {
  cash_quote_units: string;
  positions: { symbol: string; qty: string; cost_quote_units: string }[];
  equity_quote_units: string;
};
type HelloMsg = {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: { symbol: string; mint: string; price_scale: number; qty_scale: number }[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: boolean; leverage: boolean };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
};
type BatchMsg = { type: 'batch'; seq: number; t: number; bars: BarMsg[]; fills: FillMsg[]; account: AccountMsg };
type DoneMsg = { type: 'done'; seq: number; reason: string; account: AccountMsg };
type OrderMsg =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---- per-symbol state ----
type Position = {
  qty: bigint;
  entryPx: number; // average fill price, USDC per token
  peak: number; // highest close since entry, USDC per token
  bar: number; // fill bar of the first tranche
  stage: number; // 0 = no take-profit yet, 1/2/3 after TP1/TP2/TP3
  tranches: number; // buys so far
  lastBuySeq: number; // batch seq of the latest buy
  timeStage: number; // 0 = no time exit yet, 1 = half banked
};
type SymState = {
  closes: number[]; // closes in USDC per token, oldest first
  ema: number; // fast EMA of closes, NaN until the first bar
  prevClose: number;
  prevEma: number;
  pos: Position | null;
  cooldownUntil: number;
  resetDone: boolean;
  everExited: boolean;
};

const states = new Map<string, SymState>();
let symbols: { symbol: string; mint: string; price_scale: number; qty_scale: number }[] = [];
let quoteScale = 6;
let maxWeightBps = 5000;
let maxOrdersPerBar = 16;
let minNotional = 1_000_000n;
let warmupBars = 0;
let cash = 0n;
let equity = 0n;
let orderCounter = 0;

function stateFor(symbol: string): SymState {
  let s = states.get(symbol);
  if (s === undefined) {
    s = {
      closes: [],
      ema: NaN,
      prevClose: NaN,
      prevEma: NaN,
      pos: null,
      cooldownUntil: -1,
      resetDone: false,
      everExited: false,
    };
    states.set(symbol, s);
  }
  return s;
}

function priceScaleOf(symbol: string): number {
  for (const s of symbols) if (s.symbol === symbol) return s.price_scale;
  return 7;
}

function qtyScaleOf(symbol: string): number {
  for (const s of symbols) if (s.symbol === symbol) return s.qty_scale;
  return 8;
}

function toPrice(symbol: string, raw: string): number {
  return Number(raw) / 10 ** priceScaleOf(symbol);
}

// Value of qty raw units at a raw price, in quote units (bigint).
function valueQuoteUnits(symbol: string, qty: bigint, priceRaw: bigint): bigint {
  const scale = BigInt(qtyScaleOf(symbol) + priceScaleOf(symbol));
  return (qty * priceRaw * 10n ** BigInt(quoteScale)) / 10n ** scale;
}

function sma(closes: number[], len: number): number {
  let sum = 0;
  for (let i = closes.length - len; i < closes.length; i++) sum += closes[i];
  return sum / len;
}

function maxCloseBefore(closes: number[], len: number): number {
  let m = -Infinity;
  const start = Math.max(0, closes.length - 1 - len);
  for (let i = start; i < closes.length - 1; i++) if (closes[i] > m) m = closes[i];
  return m;
}

function investedQuoteUnits(): bigint {
  let total = 0n;
  for (const [symbol, s] of states) {
    if (s.pos !== null && s.closes.length > 0) {
      const closeRaw = BigInt(Math.round(s.closes[s.closes.length - 1] * 10 ** priceScaleOf(symbol)));
      total += valueQuoteUnits(symbol, s.pos.qty, closeRaw);
    }
  }
  return total;
}

// Room under the per-symbol weight cap, in quote units.
function weightRoom(symbol: string): bigint {
  const s = states.get(symbol);
  if (s === undefined || s.pos === null || s.closes.length === 0) {
    return (BigInt(maxWeightBps) * equity) / 10000n;
  }
  const closeRaw = BigInt(Math.round(s.closes[s.closes.length - 1] * 10 ** priceScaleOf(symbol)));
  const held = valueQuoteUnits(symbol, s.pos.qty, closeRaw);
  const cap = (BigInt(maxWeightBps) * equity) / 10000n;
  return cap > held ? cap - held : 0n;
}

// Size one buy tranche: half the full position target, capped by weight room,
// total-investment room and cash. Returns null when too small to bother.
function buyNotional(symbol: string): bigint | null {
  let n = (equity * BigInt(SIZE_BPS / 2)) / 10000n;
  const room = weightRoom(symbol);
  if (n > room) n = room;
  const investRoom = equity - investedQuoteUnits();
  if (n > investRoom) n = investRoom;
  if (n < MIN_BUY_UNITS) return null;
  return n;
}

function sellQty(symbol: string, pct: number): bigint | null {
  const s = states.get(symbol);
  if (s === undefined || s.pos === null) return null;
  const q = (s.pos.qty * BigInt(pct)) / 100n;
  if (q <= 0n) return null;
  return q;
}

// Decide the orders for one batch. The batch's bars, fills and account have
// already been folded into state.
function decide(seq: number): OrderMsg[] {
  const orders: OrderMsg[] = [];
  if (seq < warmupBars) return orders;
  const buys: { symbol: string; notional: bigint }[] = [];

  for (const sym of symbols) {
    const symbol = sym.symbol;
    const st = states.get(symbol);
    if (st === undefined || st.closes.length === 0) continue;
    const close = st.closes[st.closes.length - 1];
    const closeRaw = BigInt(Math.round(close * 10 ** priceScaleOf(symbol)));

    // A close below the fast EMA arms re-entry after an exit (the reset).
    if (st.pos === null && st.everExited && seq >= st.cooldownUntil && close < st.ema) {
      st.resetDone = true;
    }

    if (st.pos !== null) {
      const p = st.pos;
      if (close > p.peak) p.peak = close;
      const gain = close / p.entryPx - 1;
      const fromPeak = close / p.peak - 1;
      const held = seq - p.bar;
      let sell: bigint | null = null;
      let full = false;
      if (gain <= -STOP_LOSS) {
        sell = p.qty;
        full = true;
      } else if (p.stage === 0 && gain >= TP1) {
        sell = sellQty(symbol, FRAC1);
        p.stage = 1;
      } else if (p.stage === 1 && gain >= TP2) {
        sell = sellQty(symbol, FRAC2);
        p.stage = 2;
      } else if (p.stage === 2 && gain >= TP3) {
        sell = sellQty(symbol, FRAC3);
        p.stage = 3;
      } else if (p.stage >= 1 && fromPeak <= -TRAIL) {
        sell = p.qty;
        full = true;
      } else if (p.stage === 0 && fromPeak <= -TRAIL0) {
        sell = p.qty;
        full = true;
      } else if (p.timeStage === 0 && held >= MAX_HOLD && gain > TIME_MIN_GAIN) {
        sell = sellQty(symbol, 50);
        p.timeStage = 1;
      } else if (p.timeStage === 1 && held >= MAX_HOLD + TIME2_LAG) {
        sell = p.qty;
        full = true;
      }
      if (sell !== null && sell > 0n) {
        // A partial sell must still be worth at least the minimum notional;
        // emptying a position is exempt from that floor.
        if (!full) {
          const v = valueQuoteUnits(symbol, sell, closeRaw);
          if (v < minNotional) sell = null;
        }
        if (sell !== null) {
          if (full) {
            st.cooldownUntil = seq + COOLDOWN;
            st.resetDone = false;
            st.everExited = true;
          }
          orders.push({
            side: 'sell',
            client_id: `o${++orderCounter}`,
            symbol,
            qty: sell.toString(),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        }
        continue;
      }
      // Scale in: second tranche on continuation, third only on strength.
      if (p.tranches === 1 && seq - p.lastBuySeq >= 3 && close > st.ema && gain >= -0.001) {
        const n = buyNotional(symbol);
        if (n !== null) buys.push({ symbol, notional: n });
      } else if (
        p.tranches === 2 &&
        p.stage <= 1 &&
        gain >= PY_GAIN &&
        seq - p.lastBuySeq >= PY_MIN_BARS &&
        close > maxCloseBefore(st.closes, 60)
      ) {
        const n = buyNotional(symbol);
        if (n !== null) buys.push({ symbol, notional: n });
      }
      continue;
    }

    // No position: look for a fresh breakout entry.
    if (seq < st.cooldownUntil) continue;
    if (st.everExited && !st.resetDone) continue;
    if (st.closes.length <= REGIME_LEN) continue;
    if (close <= sma(st.closes, REGIME_LEN)) continue;
    const horizonAgo = st.closes[st.closes.length - 1 - HORIZON];
    if (close / horizonAgo - 1 < TREND_MIN) continue;
    if (close <= maxCloseBefore(st.closes, LOOKBACK)) continue;
    // Two-candle confirmation: two closes above the fast EMA, rising.
    if (!(close > st.ema && st.prevClose > st.prevEma && close >= st.prevClose)) continue;
    const n = buyNotional(symbol);
    if (n !== null) buys.push({ symbol, notional: n });
  }

  // Buys of one reply may together spend at most the cash on hand.
  let total = 0n;
  for (const b of buys) total += b.notional;
  if (total > cash && total > 0n) {
    for (const b of buys) b.notional = (b.notional * cash) / total;
  }
  for (const b of buys) {
    if (b.notional < minNotional) continue;
    if (orders.length >= maxOrdersPerBar) break;
    orders.push({
      side: 'buy',
      client_id: `o${++orderCounter}`,
      symbol: b.symbol,
      notional_quote_units: b.notional.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  return orders.slice(0, maxOrdersPerBar);
}

function applyHello(msg: HelloMsg): void {
  symbols = msg.symbols;
  quoteScale = msg.capital.quote_scale;
  maxWeightBps = msg.caps.max_weight_bps;
  maxOrdersPerBar = msg.caps.max_orders_per_bar;
  minNotional = BigInt(msg.fees.min_notional_quote_units);
  warmupBars = msg.warmup_bars ?? 0;
  cash = BigInt(msg.capital.quote_units);
  equity = cash;
  for (const s of symbols) stateFor(s.symbol);
}

function applyBatch(msg: BatchMsg): void {
  // Fills first: they tell us what our last reply actually did.
  for (const f of msg.fills) {
    if (f.status !== 'filled') continue;
    const st = stateFor(f.symbol);
    const fillPx = toPrice(f.symbol, f.price);
    const fillQty = BigInt(f.qty);
    if (fillQty <= 0n) continue;
    if (f.side === 'buy') {
      if (st.pos === null) {
        st.pos = {
          qty: fillQty,
          entryPx: fillPx,
          peak: fillPx,
          // NB: fill_bar is a millisecond timestamp, not a batch index, so
          // the position's age is counted from this batch's seq instead.
          bar: msg.seq,
          stage: 0,
          tranches: 1,
          lastBuySeq: msg.seq,
          timeStage: 0,
        };
      } else {
        const p = st.pos;
        const oldQty = p.qty;
        p.qty += fillQty;
        p.entryPx = (p.entryPx * Number(oldQty) + fillPx * Number(fillQty)) / Number(p.qty);
        if (fillPx > p.peak) p.peak = fillPx;
        p.tranches += 1;
        p.lastBuySeq = msg.seq;
      }
    } else {
      if (st.pos === null) continue;
      st.pos.qty -= fillQty;
      if (st.pos.qty <= 0n) {
        st.pos = null;
        st.cooldownUntil = msg.seq + COOLDOWN;
        st.resetDone = false;
        st.everExited = true;
      }
    }
  }

  // Bars: extend each symbol's close history and fast EMA.
  for (const b of msg.bars) {
    const st = stateFor(b.symbol);
    const close = toPrice(b.symbol, b.c);
    st.prevClose = st.closes.length > 0 ? st.closes[st.closes.length - 1] : NaN;
    st.prevEma = st.ema;
    st.closes.push(close);
    if (Number.isNaN(st.ema)) {
      st.ema = close;
    } else {
      const k = 2 / (FAST_LEN + 1);
      st.ema = close * k + st.ema * (1 - k);
    }
  }

  // Account: the harness's own books are authoritative for cash and equity.
  cash = BigInt(msg.account.cash_quote_units);
  equity = BigInt(msg.account.equity_quote_units);
  const held = new Set<string>();
  for (const p of msg.account.positions) {
    held.add(p.symbol);
    const st = stateFor(p.symbol);
    const qty = BigInt(p.qty);
    if (st.pos === null && qty > 0n) {
      // A position we do not track (should not happen): rebuild its average
      // entry price from the account's cost so exits still work.
      const cost = BigInt(p.cost_quote_units);
      const entryRaw = (cost * 10n ** BigInt(qtyScaleOf(p.symbol) + priceScaleOf(p.symbol))) / (qty * 10n ** BigInt(quoteScale));
      st.pos = {
        qty,
        entryPx: Number(entryRaw) / 10 ** priceScaleOf(p.symbol),
        peak: st.closes.length > 0 ? st.closes[st.closes.length - 1] : Number(entryRaw) / 10 ** priceScaleOf(p.symbol),
        bar: msg.seq,
        stage: 0,
        tranches: 1,
        lastBuySeq: msg.seq,
        timeStage: 0,
      };
    } else if (st.pos !== null) {
      st.pos.qty = qty;
      if (qty <= 0n) {
        st.pos = null;
        st.cooldownUntil = msg.seq + COOLDOWN;
        st.resetDone = false;
        st.everExited = true;
      }
    }
  }
  for (const [symbol, st] of states) {
    if (st.pos !== null && !held.has(symbol)) {
      st.pos = null;
      st.cooldownUntil = msg.seq + COOLDOWN;
      st.resetDone = false;
      st.everExited = true;
    }
  }
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as HelloMsg | BatchMsg | DoneMsg;
    if (msg.type === 'hello') {
      applyHello(msg as HelloMsg);
    } else if (msg.type === 'batch') {
      const batch = msg as BatchMsg;
      applyBatch(batch);
      const orders = decide(batch.seq);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      break;
    }
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
