// stocks-race-bot — trend-following DCA bot for agent-fun/bars-replay/v1.
//
// Idea: the four xStocks drift slowly with loud one-minute noise, and a full
// round trip costs ~30 bps in fees and slippage, so fast EMA scalping bleeds
// out. Instead this bot scales into an uptrend in small slices (4% of equity
// each, at most six per asset, at least 20 bars apart) and then mostly holds:
// it rides the drift, banks winners only on a real reversal, and cuts a
// position fast when the trend breaks. Entries need EMA-12 above EMA-34 and a
// positive 30-bar return; exits fire on a stop-loss, a trailing stop, or an
// EMA cross-down confirmed by a negative 60-bar return. No randomness, no
// clock, no network, no files: two runs on the same bars send the same orders.

import { createInterface } from "node:readline";

const PROTOCOL = "agent-fun/bars-replay/v1";

// --- strategy parameters (tuned on the kit dev window) ---
const FAST_EMA = 12;
const SLOW_EMA = 34;
const MOM_BARS = 30; // entry momentum lookback
const SLICE_BPS = 400; // one slice = 4% of equity
const MAX_SLICES = 6; // at most ~24% of equity per asset
const COOLDOWN_BARS = 20; // bars between two slices of one asset
const REENTRY_BARS = 60; // bars to wait after a full exit before re-entering
const NO_BUY_LAST_BARS = 60; // stop opening near the end of the window
const WINDOW_BARS = 1440; // both the dev and the race window are 1,440 bars
const STOP_LOSS_BPS = 80; // sell when 0.80% under average cost
const TRAIL_BPS = 120; // sell when 1.20% under the peak since entry
const EXIT_MOM_BARS = 60; // exit-momentum lookback
const EXIT_MOM_BPS = -60; // confirmed downtrend: 60-bar return under -0.60%
const MAX_SLIPPAGE_BPS = 200; // 2% from the latest close
const MIN_BUY_QUOTE = 5_000_000n; // 5 USDC, in micro-USDC
const MAX_ORDERS_PER_REPLY = 16; // harness cap, never approached here

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}

interface Batch {
  type: "batch";
  seq: number;
  t: number;
  bars: Bar[];
  fills: unknown[];
  account: Account;
}

interface Order {
  side: "buy" | "sell";
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

interface AssetState {
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  peak: number; // highest close since the position opened, 0 when flat
  lastBuySeq: number;
  lastExitSeq: number;
  priceScale: number;
  qtyScale: number;
}

const assets = new Map<string, AssetState>();
let quoteScale = 6;
let warmupBars = 0;
let cash = 0n;
let equity = 0n;
const holdings = new Map<string, { qty: bigint; costPerUnit: number }>();

function emaUpdate(prev: number | null, price: number, period: number): number {
  if (prev === null) return price;
  const k = 2 / (period + 1);
  return price * k + prev * (1 - k);
}

function barReturn(closes: number[], n: number): number | null {
  if (closes.length <= n) return null;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - n];
  if (then <= 0) return null;
  return ((now / then - 1) * 10_000);
}

function positionValueUsd(sym: string, close: number): number {
  const h = holdings.get(sym);
  if (!h) return 0;
  const st = assets.get(sym);
  if (!st) return 0;
  const units = Number(h.qty) / 10 ** st.qtyScale;
  return units * close;
}

function decide(batch: Batch): Order[] {
  const orders: Order[] = [];
  if (batch.seq < warmupBars) return orders;
  // seq counts warm-up batches too, so the scored window ends at
  // warmupBars + WINDOW_BARS; stop opening in its last NO_BUY_LAST_BARS.
  const isLastStretch = batch.seq >= warmupBars + WINDOW_BARS - NO_BUY_LAST_BARS;
  let cashLeft = cash;

  for (const sym of [...assets.keys()].sort()) {
    const st = assets.get(sym)!;
    if (st.closes.length === 0) continue;
    const close = st.closes[st.closes.length - 1];
    const held = holdings.get(sym);
    const heldValue = positionValueUsd(sym, close);

    // --- exits first: a position is cut whole, never trimmed ---
    if (held && held.qty > 0n) {
      if (close > st.peak) st.peak = close;
      const underCostBps = ((held.costPerUnit - close) / held.costPerUnit) * 10_000;
      const offPeakBps = st.peak > 0 ? ((st.peak - close) / st.peak) * 10_000 : 0;
      const mom60 = barReturn(st.closes, EXIT_MOM_BARS);
      const trendDown =
        st.emaFast !== null &&
        st.emaSlow !== null &&
        st.emaFast < st.emaSlow &&
        mom60 !== null &&
        mom60 < EXIT_MOM_BPS;
      if (underCostBps >= STOP_LOSS_BPS || offPeakBps >= TRAIL_BPS || trendDown) {
        orders.push({
          side: "sell",
          client_id: `s${batch.seq}-${sym}`,
          symbol: sym,
          qty: held.qty.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        st.lastExitSeq = batch.seq;
        st.peak = 0;
        continue;
      }
    } else if (st.peak !== 0) {
      st.peak = 0;
    }

    // --- entries: one more slice while the uptrend holds ---
    if (isLastStretch) continue;
    if (heldValue >= (Number(equity) / 1e6) * (SLICE_BPS / 10_000) * MAX_SLICES) continue;
    if (batch.seq - st.lastBuySeq < COOLDOWN_BARS) continue;
    if (batch.seq - st.lastExitSeq < REENTRY_BARS) continue;
    if (st.closes.length <= SLOW_EMA) continue;
    if (st.emaFast === null || st.emaSlow === null || st.emaFast <= st.emaSlow) continue;
    const mom30 = barReturn(st.closes, MOM_BARS);
    if (mom30 === null || mom30 <= 0) continue;

    const spend = (equity * BigInt(SLICE_BPS)) / 10_000n;
    if (spend < MIN_BUY_QUOTE || spend > cashLeft) continue;
    // keep the position under the 50% of equity cap with room to spare
    const capRoom = (equity / 2n) - BigInt(Math.floor(heldValue * 1e6));
    const notional = spend < capRoom ? spend : capRoom;
    if (notional < MIN_BUY_QUOTE) continue;
    orders.push({
      side: "buy",
      client_id: `b${batch.seq}-${sym}`,
      symbol: sym,
      notional_quote_units: notional.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cashLeft -= notional;
    st.lastBuySeq = batch.seq;
    if (!held) st.peak = close;
  }
  return orders.slice(0, MAX_ORDERS_PER_REPLY);
}

function applyBatch(batch: Batch): void {
  for (const bar of batch.bars) {
    const st = assets.get(bar.symbol);
    if (!st) continue;
    const close = Number(bar.c) / 10 ** st.priceScale;
    st.closes.push(close);
    if (st.closes.length > 400) st.closes.splice(0, st.closes.length - 400);
    st.emaFast = emaUpdate(st.emaFast, close, FAST_EMA);
    st.emaSlow = emaUpdate(st.emaSlow, close, SLOW_EMA);
  }
  cash = BigInt(batch.account.cash_quote_units);
  equity = BigInt(batch.account.equity_quote_units);
  holdings.clear();
  for (const p of batch.account.positions) {
    const st = assets.get(p.symbol);
    if (!st) continue;
    const qty = BigInt(p.qty);
    const units = Number(qty) / 10 ** st.qtyScale;
    const costUsd = Number(p.cost_quote_units) / 10 ** quoteScale;
    holdings.set(p.symbol, { qty, costPerUnit: units > 0 ? costUsd / units : 0 });
  }
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === "") continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === "hello") {
      const hello = msg as unknown as {
        protocol: string;
        symbols: HelloSymbol[];
        capital: { quote_scale: number };
        warmup_bars?: number;
      };
      if (hello.protocol !== PROTOCOL) throw new Error(`unsupported protocol ${hello.protocol}`);
      quoteScale = hello.capital.quote_scale;
      warmupBars = hello.warmup_bars ?? 0;
      for (const s of hello.symbols) {
        assets.set(s.symbol, {
          closes: [],
          emaFast: null,
          emaSlow: null,
          peak: 0,
          lastBuySeq: -1000000000,
          lastExitSeq: -1000000000,
          priceScale: s.price_scale,
          qtyScale: s.qty_scale,
        });
      }
    } else if (msg.type === "batch") {
      const batch = msg as unknown as Batch;
      applyBatch(batch);
      const orders = decide(batch);
      process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      break;
    } else {
      throw new Error(`unknown message type ${String(msg.type)}`);
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
