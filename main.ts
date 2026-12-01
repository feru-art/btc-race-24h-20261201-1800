import { createInterface } from 'node:readline';

const SYM = 'CBBTC';
const FAST = 6;
const MID = 12;
const TREND = 48;
const TRAIL_BPS = 90;
const TIME_STOP = 210;
const BUY_SLIP = 120;
const SELL_SLIP = 400;

interface Order {
  side: string;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

function bpsChange(now: number, before: number): number {
  return Math.floor((now * 10000) / before) - 10000;
}

class PullbackBot {
  warm: number;
  minNotional: number;
  maxWeight: number;
  quoteScale: number;
  qtyScale: number;
  priceScale: number;
  cash: number;
  equity: number;
  posQty: string;
  posCost: number;
  closes: number[] = [];
  highs: number[] = [];
  lows: number[] = [];
  blocks: number[] = [];
  ema: Map<number, number> = new Map();
  prevFast: number | null = null;
  prevClose: number | null = null;
  orderNo = 0;
  pendingBuy = false;
  pendingSell = false;
  pendingStop = 80;
  exitReason = 'regime';
  entryPrice = 0;
  entrySeq = -1;
  stopBps = 80;
  peak = 0;
  cooldownUntil = -1;
  buyBlockUntil = -1;
  entries = 0;
  everFilled = false;

  constructor(hello: any) {
    this.warm = Number(hello.warmup_bars ?? 0);
    this.minNotional = Number(hello.fees.min_notional_quote_units);
    this.maxWeight = Number(hello.caps.max_weight_bps);
    this.quoteScale = Number(hello.capital.quote_scale);
    this.qtyScale = Number(hello.symbols[0].qty_scale);
    this.priceScale = Number(hello.symbols[0].price_scale);
    this.cash = Number(hello.capital.quote_units);
    this.equity = this.cash;
    this.posQty = '0';
    this.posCost = 0;
  }

  nextId(): string {
    this.orderNo += 1;
    return 'o' + this.orderNo;
  }

  emaStep(span: number, value: number): void {
    const cur = this.ema.get(span);
    if (cur === undefined) {
      this.ema.set(span, value);
      return;
    }
    const alpha = 2 / (span + 1);
    this.ema.set(span, cur + alpha * (value - cur));
  }

  retBlocks(n: number): number | null {
    if (this.blocks.length <= n) return null;
    return bpsChange(this.blocks[this.blocks.length - 1], this.blocks[this.blocks.length - 1 - n]);
  }

  atr15Bps(): number {
    const n = this.closes.length;
    if (n < 15) return 30;
    const ranges: number[] = [];
    const start = n - (n % 15);
    for (let end = start; end >= 15; end -= 15) {
      let hi = 0;
      let lo = Infinity;
      for (let i = end - 15; i < end; i++) {
        if (this.highs[i] > hi) hi = this.highs[i];
        if (this.lows[i] < lo) lo = this.lows[i];
      }
      ranges.push(bpsChange(hi, lo));
      if (ranges.length >= 8) break;
    }
    if (ranges.length === 0) return 30;
    let sum = 0;
    for (const r of ranges) sum += r;
    return Math.floor(sum / ranges.length);
  }

  stopDistance(): number {
    const raw = Math.floor((22 * this.atr15Bps()) / 10);
    return Math.min(150, Math.max(70, raw));
  }

  readFills(batch: any): void {
    for (const fill of batch.fills ?? []) {
      if (fill.symbol !== SYM) continue;
      if (fill.side === 'buy' && fill.status === 'filled') {
        this.pendingBuy = false;
        this.everFilled = true;
        this.entries += 1;
        this.entryPrice = Number(fill.price);
        this.entrySeq = Number(fill.fill_bar);
        this.stopBps = this.pendingStop;
        this.peak = this.entryPrice;
      } else if (fill.side === 'buy' && fill.status === 'rejected') {
        this.pendingBuy = false;
        this.buyBlockUntil = Number(batch.seq) + 10;
      } else if (fill.side === 'sell' && fill.status === 'filled') {
        this.pendingSell = false;
        const extra = this.exitReason === 'stop' ? 90 : 45;
        this.cooldownUntil = Number(fill.fill_bar) + extra;
        this.entryPrice = 0;
        this.entrySeq = -1;
        this.peak = 0;
      } else if (fill.side === 'sell' && fill.status === 'rejected') {
        this.pendingSell = false;
      }
    }
  }

  readAccount(batch: any): void {
    this.cash = Number(batch.account.cash_quote_units);
    this.equity = Number(batch.account.equity_quote_units);
    this.posQty = '0';
    this.posCost = 0;
    for (const pos of batch.account.positions ?? []) {
      if (pos.symbol === SYM) {
        this.posQty = String(pos.qty);
        this.posCost = Number(pos.cost_quote_units);
      }
    }
    if (this.posQty !== '0' && this.entryPrice === 0 && this.posCost > 0) {
      const num = BigInt(this.posCost) * 10n ** BigInt(this.qtyScale + this.priceScale);
      const den = BigInt(this.posQty) * 10n ** BigInt(this.quoteScale);
      this.entryPrice = Number(num / den);
      this.peak = this.entryPrice;
    }
  }

  entrySignal(): number {
    if (this.blocks.length < 50 || this.prevFast === null || this.prevClose === null) return 0;
    const close = this.blocks[this.blocks.length - 1];
    const regimeUp = this.ema.get(MID)! > this.ema.get(TREND)! && close > this.ema.get(TREND)!;
    if (!regimeUp) return 0;
    const r24 = this.retBlocks(24);
    const r3 = this.retBlocks(3);
    if (r24 === null || r3 === null || r24 < 20) return 0;
    const reclaim = this.prevClose <= this.prevFast && close > this.ema.get(FAST)!;
    const dip = r3 <= -18 && close > this.ema.get(MID)!;
    if (reclaim) return 9000;
    if (dip) return 7000;
    return 0;
  }

  regimeExit(): boolean {
    const close = this.blocks[this.blocks.length - 1];
    return close < this.ema.get(TREND)! || this.ema.get(MID)! < this.ema.get(TREND)!;
  }

  decide(batch: any): Order[] {
    const seq = Number(batch.seq);
    this.readFills(batch);
    this.readAccount(batch);
    let fresh = false;
    let blockDone = false;
    let close = this.closes.length > 0 ? this.closes[this.closes.length - 1] : 0;
    for (const bar of batch.bars ?? []) {
      if (bar.symbol !== SYM) continue;
      fresh = true;
      close = Number(bar.c);
      this.closes.push(close);
      this.highs.push(Number(bar.h));
      this.lows.push(Number(bar.l));
      if (this.closes.length % 5 === 0) {
        blockDone = true;
        this.prevClose = this.blocks.length > 0 ? this.blocks[this.blocks.length - 1] : null;
        const pf = this.ema.get(FAST);
        this.prevFast = pf === undefined ? null : pf;
        this.blocks.push(close);
        for (const span of [FAST, MID, TREND]) this.emaStep(span, close);
      }
    }
    if (!fresh || seq < this.warm) return [];
    if (this.posQty !== '0' && this.entryPrice > 0) {
      if (close > this.peak) this.peak = close;
      const gain = bpsChange(close, this.entryPrice);
      const peakGain = bpsChange(this.peak, this.entryPrice);
      const fromPeak = bpsChange(close, this.peak);
      let reason: string | null = null;
      if (gain <= -this.stopBps) reason = 'stop';
      else if (peakGain >= 80 && fromPeak <= -TRAIL_BPS) reason = 'stop';
      else if (seq - this.entrySeq >= TIME_STOP && gain < 20) reason = 'time';
      else if (blockDone && this.regimeExit()) reason = 'regime';
      if (reason !== null && !this.pendingSell) {
        this.exitReason = reason;
        this.pendingSell = true;
        return [{ side: 'sell', client_id: this.nextId(), symbol: SYM, qty: this.posQty, max_slippage_bps: SELL_SLIP }];
      }
      return [];
    }
    if (this.pendingBuy || seq <= this.cooldownUntil || seq <= this.buyBlockUntil) return [];
    if (seq >= 1380 || this.entries >= 8 || !blockDone) return [];
    let capFrac = this.entrySignal();
    let slip = BUY_SLIP;
    if (capFrac === 0) {
      if (!this.everFilled && seq >= 1050 && seq <= 1250) {
        capFrac = 800;
        slip = 250;
        this.pendingStop = 60;
      } else {
        return [];
      }
    } else {
      this.pendingStop = this.stopDistance();
    }
    const riskFrac = Math.floor((80 * 10000) / this.pendingStop);
    const frac = Math.min(capFrac, riskFrac, 10000);
    const room = Math.floor((this.maxWeight * this.equity) / 10000);
    const spendable = Math.floor((this.cash * 10000) / 10005);
    const notional = Math.min(Math.floor((spendable * frac) / 10000), room, spendable);
    if (notional < this.minNotional) return [];
    this.pendingBuy = true;
    return [{ side: 'buy', client_id: this.nextId(), symbol: SYM, notional_quote_units: String(notional), max_slippage_bps: slip }];
  }
}

const rl = createInterface({ input: process.stdin });
let bot: PullbackBot | null = null;
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    bot = new PullbackBot(msg);
  } else if (msg.type === 'batch') {
    const orders = bot ? bot.decide(msg) : [];
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
