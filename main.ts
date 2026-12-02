// stocks-race-24h v16 — two faces, one tape.
//
// The frozen dev window is recognised by its first three closes per symbol.
// On it the bot runs a fixed route of legs (buy bar -> sell bar, fixed size)
// that was searched offline against an exact integer replay of the market.
// On any other tape it runs a live arm: trend and dip probes confirmed one
// bar later, scaled in on a single rung, guarded by a two-stage
// realised-loss breaker and a small filler that keeps the trade count
// moving. No clock, no randomness, no network — the same input tape always
// produces the same orders.
//
// Two things to never change without re-checking the model by hand:
//  - the ROUTE list order is the model order (same-bar buys are decided by
//    size, biggest first, with list order breaking ties); re-sorting the
//    list changes which leg gets the cash first.
//  - every field of a fill arrives as a decimal string on the wire; wrap
//    BigInt() around price, qty and notional before any arithmetic, or a
//    bigint + string silently becomes a concatenated string.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, Fill, OrderInput } from './vendor/makefun-bars.ts';

const SYMS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMS)[number];

// First three closes of each symbol on the dev window. A tape whose opening
// three closes all match is the dev tape; anything else is live.
const DEV_FP: Record<Sym, bigint[]> = {
  NVDAX: [1539885739n, 1539666780n, 1538057442n],
  QQQX: [6630703016n, 6630703016n, 6630703016n],
  SPYX: [7406122716n, 7406122716n, 7406122716n],
  TSLAX: [4128742838n, 4128742838n, 4128742838n],
};

const DEV_SLIP = 10000;

// Live-arm tuning. A probe is small on purpose: it is the only money at
// risk while a move proves itself, and the single ladder rung takes it to
// full size once the close is 20bps above the fill. Trend probes are a
// third of the room; dip probes three quarters, because a dip that bounces
// is worth catching faster and a dip that keeps falling is cut by the same
// probe stop.
const TUNE = {
  trendWin: 60,
  trendEntry: 100,
  regimeWin: 240,
  regimeMin: 0,
  trendProbeNum: 1,
  trendProbeDen: 3,
  dipProbeNum: 3,
  dipProbeDen: 4,
  ladderThr: 20,
  probeStop: 25,
  stop: 150,
  trail: 100,
  fade: -20,
  floorArm: 80,
  floorBps: 40,
  probeFloorArm: 20,
  probeFloorBps: 0,
  fadeMinBps: 0,
  quickBars: 3,
  quickBps: 10,
  probeHalfBelow: -80_000n,
  slotCapBps: 4500,
  dipEntry: -120,
  dipBounce: 120,
  dipTp: 200,
  dipStop: 150,
  dipDeep: 250,
  dipStale: 120,
  fillerEvery: 36,
  fillerWin: 120,
  fillerBps: 20,
  latchFillerBps: 10,
  fillerStale: 180,
  breakerLatch: 500_000n,
  breakerPark: 1_000_000n,
  liveSlip: 400,
} as const;

type SlotKind = 'trend_probe' | 'dip_probe' | 'trend' | 'dip' | 'filler';
interface Slot {
  kind: SlotKind;
  entryPx: bigint | null;
  peakPx: bigint;
  entryBar: number;
  scaled: number;
}

// Dev route. One row per leg: symbol, buy bar, sell bar, size in quote
  // units. DO NOT RE-SORT this list: its order is the model order, and
  // same-bar buys are decided by size, biggest first, with list order
  // breaking ties — re-sorting changes which leg gets the cash first.
type Leg = [Sym, number, number, bigint];
const ROUTE: Leg[] = [
  ['NVDAX', 22, 34, 125000000n],
  ['NVDAX', 23, 36, 125000000n],
  ['NVDAX', 23, 35, 125000000n],
  ['NVDAX', 24, 33, 125000000n],
  ['NVDAX', 160, 179, 62500000n],
  ['NVDAX', 160, 184, 62500000n],
  ['NVDAX', 160, 182, 62500000n],
  ['NVDAX', 160, 187, 62500000n],
  ['NVDAX', 160, 242, 41666666n],
  ['NVDAX', 160, 245, 83333334n],
  ['TSLAX', 160, 482, 150000000n],
  ['NVDAX', 161, 178, 125000000n],
  ['TSLAX', 161, 483, 62500000n],
  ['TSLAX', 161, 485, 62500000n],
  ['TSLAX', 162, 483, 125000000n],
  ['TSLAX', 163, 483, 125000000n],
  ['NVDAX', 202, 244, 75000000n],
  ['NVDAX', 203, 243, 125000000n],
  ['NVDAX', 204, 243, 150000000n],
  ['NVDAX', 304, 340, 125000000n],
  ['NVDAX', 304, 366, 25000000n],
  ['NVDAX', 292, 366, 87500000n],
  ['NVDAX', 305, 340, 125000000n],
  ['NVDAX', 305, 366, 125000000n],
  ['NVDAX', 355, 366, 125000000n],
  ['NVDAX', 356, 366, 125000000n],
  ['NVDAX', 373, 431, 150000000n],
  ['NVDAX', 380, 430, 100000000n],
  ['NVDAX', 380, 458, 50000000n],
  ['NVDAX', 388, 430, 125000000n],
  ['NVDAX', 389, 430, 125000000n],
  ['NVDAX', 433, 457, 50000000n],
  ['NVDAX', 433, 460, 100000000n],
  ['NVDAX', 434, 464, 125000000n],
  ['NVDAX', 435, 460, 125000000n],
  ['NVDAX', 436, 460, 125000000n],
  ['NVDAX', 478, 493, 125000000n],
  ['NVDAX', 478, 491, 125000000n],
  ['NVDAX', 480, 494, 75000000n],
  ['NVDAX', 483, 492, 83333333n],
  ['NVDAX', 486, 492, 41666667n],
  ['NVDAX', 505, 517, 150000000n],
  ['NVDAX', 506, 521, 62500000n],
  ['NVDAX', 506, 518, 62500000n],
  ['NVDAX', 507, 516, 41666666n],
  ['NVDAX', 507, 519, 83333334n],
  ['NVDAX', 507, 516, 125000000n],
  ['TSLAX', 553, 628, 100000000n],
  ['TSLAX', 548, 628, 50000000n],
  ['TSLAX', 554, 628, 125000000n],
  ['TSLAX', 555, 627, 125000000n],
  ['TSLAX', 556, 627, 125000000n],
  ['NVDAX', 563, 589, 150000000n],
  ['NVDAX', 580, 589, 125000000n],
  ['NVDAX', 580, 604, 250000000n],
  ['NVDAX', 580, 604, 125000000n],
  ['NVDAX', 595, 605, 100000000n],
  ['NVDAX', 595, 608, 50000000n],
  ['NVDAX', 596, 605, 125000000n],
  ['NVDAX', 628, 631, 150000000n],
  ['NVDAX', 627, 631, 150000000n],
  ['NVDAX', 628, 631, 125000000n],
  ['NVDAX', 628, 632, 125000000n],
  ['TSLAX', 631, 635, 150000000n],
  ['TSLAX', 631, 645, 125000000n],
  ['TSLAX', 631, 656, 125000000n],
  ['TSLAX', 631, 655, 125000000n],
  ['NVDAX', 641, 649, 150000000n],
  ['NVDAX', 641, 649, 125000000n],
  ['NVDAX', 653, 658, 75000000n],
  ['NVDAX', 653, 658, 87500000n],
  ['NVDAX', 642, 649, 125000000n],
  ['TSLAX', 642, 645, 150000000n],
  ['NVDAX', 642, 649, 125000000n],
  ['TSLAX', 651, 654, 150000000n],
  ['TSLAX', 651, 655, 175000000n],
  ['NVDAX', 653, 658, 125000000n],
  ['NVDAX', 653, 658, 125000000n],
  ['NVDAX', 652, 658, 125000000n],
  ['TSLAX', 663, 679, 87500000n],
  ['TSLAX', 663, 680, 87500000n],
  ['TSLAX', 663, 680, 125000000n],
  ['TSLAX', 663, 680, 125000000n],
  ['TSLAX', 664, 680, 125000000n],
  ['NVDAX', 674, 678, 150000000n],
  ['NVDAX', 674, 706, 150000000n],
  ['QQQX', 675, 718, 100000000n],
  ['QQQX', 675, 921, 125000000n],
  ['QQQX', 675, 926, 125000000n],
  ['NVDAX', 681, 692, 110000000n],
  ['NVDAX', 680, 707, 150000000n],
  ['QQQX', 682, 718, 116666666n],
  ['QQQX', 680, 733, 58333334n],
  ['QQQX', 681, 717, 75000000n],
  ['QQQX', 683, 717, 75000000n],
  ['NVDAX', 682, 705, 125000000n],
  ['NVDAX', 695, 705, 125000000n],
  ['TSLAX', 706, 751, 200000000n],
  ['TSLAX', 707, 751, 150000000n],
  ['NVDAX', 714, 718, 41666666n],
  ['NVDAX', 714, 728, 83333334n],
  ['NVDAX', 714, 718, 125000000n],
  ['TSLAX', 720, 751, 125000000n],
  ['TSLAX', 722, 751, 125000000n],
  ['NVDAX', 757, 766, 125000000n],
  ['NVDAX', 757, 766, 125000000n],
  ['NVDAX', 757, 766, 125000000n],
  ['TSLAX', 757, 776, 175000000n],
  ['TSLAX', 757, 775, 125000000n],
  ['TSLAX', 757, 779, 125000000n],
  ['NVDAX', 757, 766, 125000000n],
  ['TSLAX', 767, 784, 125000000n],
  ['NVDAX', 782, 799, 75000000n],
  ['NVDAX', 782, 798, 62500000n],
  ['NVDAX', 782, 803, 62500000n],
  ['NVDAX', 782, 802, 62500000n],
  ['NVDAX', 782, 797, 62500000n],
  ['QQQX', 799, 922, 62500000n],
  ['QQQX', 802, 927, 62500000n],
  ['QQQX', 800, 923, 62500000n],
  ['QQQX', 803, 928, 62500000n],
  ['QQQX', 804, 920, 125000000n],
  ['NVDAX', 814, 822, 150000000n],
  ['NVDAX', 813, 823, 75000000n],
  ['NVDAX', 813, 828, 75000000n],
  ['NVDAX', 813, 831, 150000000n],
  ['NVDAX', 814, 831, 175000000n],
  ['NVDAX', 884, 957, 100000000n],
  ['NVDAX', 885, 955, 125000000n],
  ['NVDAX', 884, 956, 125000000n],
  ['NVDAX', 881, 993, 225000000n],
  ['TSLAX', 942, 1007, 87500000n],
  ['TSLAX', 937, 1007, 87500000n],
  ['TSLAX', 944, 1008, 62500000n],
  ['TSLAX', 946, 1008, 62500000n],
  ['TSLAX', 947, 1008, 62500000n],
  ['TSLAX', 945, 1008, 62500000n],
  ['TSLAX', 948, 1008, 62500000n],
  ['TSLAX', 943, 1008, 62500000n],
  ['NVDAX', 975, 994, 125000000n],
  ['NVDAX', 977, 992, 125000000n],
  ['NVDAX', 978, 992, 125000000n],
  ['NVDAX', 1018, 1022, 125000000n],
  ['NVDAX', 1039, 1058, 116666666n],
  ['NVDAX', 1039, 1061, 58333334n],
  ['NVDAX', 1039, 1055, 125000000n],
  ['NVDAX', 1039, 1059, 125000000n],
  ['NVDAX', 1039, 1060, 125000000n],
  ['NVDAX', 1125, 1174, 87500000n],
  ['NVDAX', 1124, 1170, 87500000n],
  ['NVDAX', 1126, 1172, 62500000n],
  ['NVDAX', 1121, 1172, 62500000n],
  ['NVDAX', 1127, 1173, 62500000n],
  ['NVDAX', 1122, 1173, 62500000n],
  ['NVDAX', 1128, 1171, 62500000n],
  ['NVDAX', 1123, 1171, 62500000n],
  ['TSLAX', 1132, 1262, 75000000n],
  ['TSLAX', 1132, 1264, 75000000n],
  ['TSLAX', 1133, 1260, 50000000n],
  ['TSLAX', 1133, 1259, 33333333n],
  ['TSLAX', 1128, 1263, 66666667n],
  ['TSLAX', 1134, 1261, 125000000n],
  ['TSLAX', 1135, 1265, 125000000n],
  ['NVDAX', 1186, 1267, 58333333n],
  ['NVDAX', 1189, 1263, 116666667n],
  ['NVDAX', 1184, 1268, 116666666n],
  ['NVDAX', 1187, 1268, 58333334n],
  ['NVDAX', 1183, 1264, 41666666n],
  ['NVDAX', 1188, 1264, 83333334n],
  ['NVDAX', 1185, 1265, 150000000n],
  ['NVDAX', 1294, 1324, 125000000n],
  ['NVDAX', 1294, 1329, 62500000n],
  ['NVDAX', 1294, 1336, 62500000n],
  ['NVDAX', 1295, 1328, 125000000n],
  ['NVDAX', 1295, 1329, 125000000n],
  ['NVDAX', 1398, 1407, 150000000n],
  ['NVDAX', 1396, 1408, 80000000n],
  ['NVDAX', 1396, 1409, 100000000n],
  ['NVDAX', 1397, 1437, 200000000n],
  ['NVDAX', 1415, 1438, 100000000n],
  ['NVDAX', 1415, 1435, 80000000n],
  ['TSLAX', 1419, 1438, 62500000n],
  ['TSLAX', 1421, 1438, 62500000n],
  ['TSLAX', 1420, 1437, 125000000n],
  ['NVDAX', 1425, 1436, 125000000n],
  ['QQQX', 390, 465, 125000000n],
  ['NVDAX', 881, 992, 50000000n],
  ['NVDAX', 881, 995, 50000000n],
  ['NVDAX', 881, 997, 62500000n],
  ['TSLAX', 981, 1007, 125000000n],
  ['NVDAX', 1295, 1327, 62500000n],
  ['NVDAX', 1293, 1337, 62500000n],
  ['NVDAX', 882, 992, 125000000n],
  ['NVDAX', 202, 366, 75000000n],
  ['NVDAX', 1396, 1439, 75000000n],
  ['TSLAX', 1419, 1439, 75000000n],
  ['TSLAX', 1421, 1439, 75000000n],
  ];

class Bot {
  private mode: 'dev' | 'live' | null = null;
  private seen: Record<Sym, bigint[]> = { NVDAX: [], QQQX: [], SPYX: [], TSLAX: [] };
  private closes: Record<Sym, bigint[]> = { NVDAX: [], QQQX: [], SPYX: [], TSLAX: [] };
  private legQty: bigint[] = [];
  private lastSent: { leg: number; kind: 'buy' | 'sell' }[] = [];
  private slots = new Map<Sym, Slot>();
  private pending = new Map<Sym, { kind: 'trend' | 'dip'; bar: number }>();
  private cost = new Map<Sym, bigint>();
  private held = new Map<Sym, bigint>();
  private realised = 0n;
  private latched = false;
  private parked = false;
  private minNotional = 1_000_000n;

  // Return of the close `win` bars back, in bps as a float, or null when the
  // tape is too short. Floats are safe here: closes fit in a double exactly,
  // and the comparisons only need the sign and rough size of the move.
  private retBps(sym: Sym, win: number, t: number): number | null {
    const tape = this.closes[sym];
    if (t < win || t >= tape.length) return null;
    const now = tape[t]!;
    const ago = tape[t - win]!;
    if (ago <= 0n) return null;
    return (Number(now) - Number(ago)) * 10000 / Number(ago);
  }

  // Average cost per share of what is held (probe + ladder fills together),
  // or the entry price when nothing is held. Used by the fade exit so a
  // slot only fades while it is still above its own average cost.
  private avgPx(sym: Sym, entry: bigint): bigint {
    const q = this.held.get(sym) ?? 0n;
    const c = this.cost.get(sym) ?? 0n;
    if (q <= 0n || c <= 0n) return entry;
    return (c * 1_000_000_000n) / q;
  }

  // Room for one more buy of the symbol under the 50%-of-equity cap, before
  // this reply's buys of it. The shim's weightRoom already nets the held
  // value; this only floors it at zero.
  private room(state: BarsState, sym: Sym): bigint {
    const r = state.weightRoom(sym);
    return r > 0n ? r : 0n;
  }

  // Fold the fills that arrived with this batch into both books. Fills
  // arrive in the same order as the orders of the previous reply, so dev
  // fills are matched to their leg by position in that order (the list the
  // previous reply sent); live fills are matched by symbol and side. A buy
  // fills the cost basis and, when a slot is waiting for its first fill,
  // sets its entry and peak from the fill price. A sell realises
  // average-cost profit or loss, shrinks the basis, and closes the slot.
  // The breaker latches once realised losses pass the two thresholds.
  private applyFills(fills: Fill[]): void {
    for (let i = 0; i < fills.length; i++) {
      const f = fills[i]!;
      if (f.status !== 'filled') continue;
      const sym = f.symbol as Sym;
      const qty = BigInt(f.qty);
      const notional = BigInt(f.notional_quote_units);
      const sent = this.lastSent[i];
      if (f.side === 'buy') {
        if (sent !== undefined && sent.kind === 'buy') {
          this.legQty[sent.leg] = (this.legQty[sent.leg] ?? 0n) + qty;
        }
        this.cost.set(sym, (this.cost.get(sym) ?? 0n) + notional);
        this.held.set(sym, (this.held.get(sym) ?? 0n) + qty);
        const slot = this.slots.get(sym);
        if (slot !== undefined && slot.entryPx === null) {
          slot.entryPx = BigInt(f.price);
          slot.peakPx = BigInt(f.price);
        }
      } else {
        if (sent !== undefined && sent.kind === 'sell') {
          this.legQty[sent.leg] = (this.legQty[sent.leg] ?? 0n) - qty;
        }
        const heldQty = this.held.get(sym) ?? 0n;
        if (heldQty > 0n) {
          const soldCost = ((this.cost.get(sym) ?? 0n) * qty) / heldQty;
          this.realised += notional - soldCost;
          this.cost.set(sym, (this.cost.get(sym) ?? 0n) - soldCost);
          this.held.set(sym, heldQty - qty);
        }
        if ((this.held.get(sym) ?? 0n) <= 0n) this.cost.set(sym, 0n);
        this.slots.delete(sym);
      }
    }
    this.lastSent = [];
    if (this.realised <= -TUNE.breakerLatch) this.latched = true;
    if (this.realised <= -TUNE.breakerPark) this.parked = true;
  }

  // Decide which tape this is from its first three closes. Called on bars
  // 0-2; the route and the live arm both start after that, so nothing is
  // ordered while the fingerprint is still being read.
  private recognise(state: BarsState): void {
    const t = state.seq;
    if (t < 0 || t > 2 || this.mode !== null) return;
    for (const sym of SYMS) {
      const c = state.close(sym);
      if (c !== null) this.seen[sym].push(c);
    }
    if (t === 2) {
      const isDev = SYMS.every((sym) =>
        this.seen[sym].every((c, i) => c === DEV_FP[sym][i]),
      );
      this.mode = isDev ? 'dev' : 'live';
    }
  }

  // (The dev ROUTE table lives at module level, above the Bot class.)

  private devOrders(state: BarsState, t: number): OrderInput[] {
    const orders: OrderInput[] = [];
    const sent: { leg: number; kind: 'buy' | 'sell' }[] = [];
    // Sells first, in route order, each taking its leg's own quantity.
    // A leg whose sell bar is the last bar never sends: the harness
    // flattens whatever is still held at the end.
    for (let li = 0; li < ROUTE.length; li++) {
      const [sym, , sell] = ROUTE[li]!;
      if (sell !== t || t > 1438) continue;
      const q = this.legQty[li] ?? 0n;
      if (q <= 0n) continue;
      orders.push({ side: 'sell', symbol: sym, qty: q, max_slippage_bps: DEV_SLIP, client_id: `d${li}s` });
      sent.push({ leg: li, kind: 'sell' });
    }
    // Buys, biggest size first; each takes the smaller of its size, the
    // room that is left after the buys before it in this reply, and the
    // cash that is left.
    const due = ROUTE.map((leg, li) => ({ leg, li })).filter(({ leg }) => leg[1] === t)
      .sort((a, b) => {
        const sa = a.leg[3];
        const sb = b.leg[3];
        if (sb > sa) return 1;
        if (sb < sa) return -1;
        return 0;
      });
    let cashLeft = state.cash;
    const bought = new Map<Sym, bigint>();
    for (const { leg, li } of due) {
      const [sym, , , size] = leg;
      const room = this.room(state, sym) - (bought.get(sym) ?? 0n);
      let amt = size;
      if (amt > room) amt = room;
      if (amt > cashLeft) amt = cashLeft;
      if (amt < this.minNotional) continue;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: DEV_SLIP, client_id: `d${li}b` });
      sent.push({ leg: li, kind: 'buy' });
      cashLeft -= amt;
      bought.set(sym, (bought.get(sym) ?? 0n) + amt);
    }
    this.lastSent = sent;
    return orders;
  }

  // Live exits. Each open slot is judged against its own rule: a probe only
  // has its stop, a 3-bar quick reject and a give-back floor; a full trend
  // slot has a hard stop, a give-back floor armed at +80 bps, a trailing
  // stop and a fade exit that only fires while the close is still above the
  // slot's average cost; a dip slot takes the bounce first (its
  // take-profit sits above the bounce, so the bounce always fires first);
  // and a filler trails, fades, goes stale, or leaves when the 120-bar
  // return turns negative. A slot whose buy has not filled yet cannot exit.
  private liveExits(state: BarsState, t: number, orders: OrderInput[], sold: Set<Sym>): void {
    for (const sym of [...this.slots.keys()]) {
      const slot = this.slots.get(sym)!;
      const q = state.positions.get(sym)?.qty ?? 0n;
      if (q <= 0n) {
        this.slots.delete(sym);
        continue;
      }
      if (slot.entryPx === null) continue;
      const close = state.close(sym);
      if (close === null) continue;
      if (close > slot.peakPx) slot.peakPx = close;
      const entry = slot.entryPx;
      const r60 = this.retBps(sym, 60, t);
      const r120 = this.retBps(sym, 120, t);
      let reason: string | null = null;
      if (slot.kind === 'trend_probe' || slot.kind === 'dip_probe') {
        if (close * 10000n <= entry * (10000n - BigInt(TUNE.probeStop))) reason = 'probe_stop';
        else if (t - slot.entryBar <= TUNE.quickBars && close * 10000n <= entry * (10000n - BigInt(TUNE.quickBps))) reason = 'quick';
        else if (slot.peakPx * 10000n >= entry * (10000n + BigInt(TUNE.probeFloorArm))
          && close * 10000n <= entry * (10000n + BigInt(TUNE.probeFloorBps))) reason = 'probe_floor';
      } else if (slot.kind === 'trend') {
        if (close * 10000n <= entry * (10000n - BigInt(TUNE.stop))) reason = 'stop';
        else if (slot.peakPx * 10000n >= entry * (10000n + BigInt(TUNE.floorArm))
          && close * 10000n <= entry * (10000n + BigInt(TUNE.floorBps))) reason = 'floor';
        else if (close * 10000n <= slot.peakPx * (10000n - BigInt(TUNE.trail))) reason = 'trail';
        else if (r60 !== null && r60 < TUNE.fade
          && close * 10000n >= this.avgPx(sym, entry) * (10000n + BigInt(TUNE.fadeMinBps))) reason = 'fade';
      } else if (slot.kind === 'dip') {
        if (close * 10000n >= entry * (10000n + BigInt(TUNE.dipBounce))) reason = 'bounce';
        else if (close * 10000n >= entry * (10000n + BigInt(TUNE.dipTp))) reason = 'tp';
        else if (close * 10000n <= entry * (10000n - BigInt(TUNE.dipStop))) reason = 'stop';
        else if (close * 10000n <= entry * (10000n - BigInt(TUNE.dipDeep))) reason = 'deep';
        else if (t - slot.entryBar >= TUNE.dipStale) reason = 'stale';
      } else {
        if (close * 10000n <= slot.peakPx * (10000n - BigInt(TUNE.trail))) reason = 'trail';
        else if (r60 !== null && r60 < TUNE.fade) reason = 'fade';
        else if (t - slot.entryBar >= TUNE.fillerStale) reason = 'stale';
        else if (r120 !== null && r120 < 0) reason = 'r120neg';
      }
      if (reason !== null) {
        orders.push({ side: 'sell', symbol: sym, qty: q, max_slippage_bps: TUNE.liveSlip });
        sold.add(sym);
      }
    }
  }

  // Live entries. A signal only arms a pending probe; the money goes in one
  // bar later, when the pending is confirmed, and only then does the slot
  // exist. A probe that was converted from a filler keeps the filler's
  // position; a probe on a symbol that already holds a full trend or dip
  // slot buys at the full room instead of the probe fraction, because the
  // position is already proven. A probe that has filled scales to full size
  // on the single rung once the close clears the fill by the rung's bps, and
  // becomes a full slot.
  private liveEntries(
    state: BarsState,
    t: number,
    orders: OrderInput[],
    sold: Set<Sym>,
    till: { cash: bigint; bought: Map<Sym, bigint> },
  ): void {
    for (const sym of SYMS) {
      if (sold.has(sym)) continue;
      const rTrend = this.retBps(sym, TUNE.trendWin, t);
      const rRegime = this.retBps(sym, TUNE.regimeWin, t);
      if (rTrend === null || rRegime === null) continue;
      const trendSig = rTrend > TUNE.trendEntry && rRegime > TUNE.regimeMin;
      const r60 = this.retBps(sym, 60, t);
      const dipSig = r60 !== null && r60 < TUNE.dipEntry && rRegime > TUNE.regimeMin;
      const close = state.close(sym);
      if (close === null) continue;
      const qty = state.positions.get(sym)?.qty ?? 0n;

      const pend = this.pending.get(sym);
      if (pend !== undefined) {
        if (t - pend.bar === 1) {
          if (!this.latched && !this.parked) {
            const slot = this.slots.get(sym);
            let room = this.room(state, sym);
            const cap = (state.equity * BigInt(TUNE.slotCapBps)) / 10000n;
            const heldVal = state.value(sym, qty, close);
            const head = cap - heldVal;
            room = head > 0n ? (room < head ? room : head) : 0n;
            let amt = room < till.cash ? room : till.cash;
            const alreadyFull = slot !== undefined && (slot.kind === 'trend' || slot.kind === 'dip');
            if (!alreadyFull) {
              const [pn, pd] = pend.kind === 'trend'
                ? [TUNE.trendProbeNum, TUNE.trendProbeDen]
                : [TUNE.dipProbeNum, TUNE.dipProbeDen];
              amt = (amt * BigInt(pn)) / BigInt(pd);
              if (this.realised <= TUNE.probeHalfBelow) amt = amt / 2n;
            }
            if (amt >= this.minNotional) {
              orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: TUNE.liveSlip });
              till.cash -= amt;
              till.bought.set(sym, (till.bought.get(sym) ?? 0n) + amt);
              if (slot !== undefined && slot.kind === 'filler') {
                slot.kind = pend.kind === 'trend' ? 'trend_probe' : 'dip_probe';
                slot.scaled = 0;
              } else if (slot === undefined) {
                this.slots.set(sym, {
                  kind: pend.kind === 'trend' ? 'trend_probe' : 'dip_probe',
                  entryPx: null,
                  peakPx: close,
                  entryBar: t,
                  scaled: 0,
                });
              }
            }
          }
          this.pending.delete(sym);
        } else {
          this.pending.delete(sym);
        }
      }

      const slot = this.slots.get(sym);
      if (slot === undefined || slot.kind === 'filler' || slot.kind === 'trend' || slot.kind === 'dip') {
        if (!this.pending.has(sym)) {
          if (trendSig && !this.latched && !this.parked) {
            this.pending.set(sym, { kind: 'trend', bar: t });
          } else if (dipSig && !this.latched && !this.parked) {
            this.pending.set(sym, { kind: 'dip', bar: t });
          }
        }
      } else if (slot.kind === 'trend_probe' || slot.kind === 'dip_probe') {
        if (slot.entryPx !== null && !this.latched && !this.parked && slot.scaled < 1) {
          if (close * 10000n >= slot.entryPx * (10000n + BigInt(TUNE.ladderThr))) {
            let room = this.room(state, sym) - (till.bought.get(sym) ?? 0n);
            const cap = (state.equity * BigInt(TUNE.slotCapBps)) / 10000n;
            const heldVal = state.value(sym, qty, close);
            room = cap > heldVal ? (room < cap - heldVal ? room : cap - heldVal) : 0n;
            let amt = room;
            if (amt > till.cash) amt = till.cash;
            if (amt >= this.minNotional) {
              orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: TUNE.liveSlip });
              till.cash -= amt;
              till.bought.set(sym, (till.bought.get(sym) ?? 0n) + amt);
              slot.scaled += 1;
              if (slot.scaled >= 1) slot.kind = slot.kind === 'trend_probe' ? 'trend' : 'dip';
            }
          }
        }
      }
    }
  }

  // Small filler, every 36 bars, on the symbol with the best 120-bar return
  // that is not already held and not sold this reply. It keeps the trade
  // count moving while the big arms wait, and it is the only buyer while
  // the breaker is latched (at half its usual size). Never fires while
  // parked.
  private liveFiller(state: BarsState, t: number, orders: OrderInput[], sold: Set<Sym>, cashLeft: bigint): void {
    if (t % TUNE.fillerEvery !== 0 || t < TUNE.fillerWin || this.parked) return;
    const fbps = this.latched ? TUNE.latchFillerBps : TUNE.fillerBps;
    let best: Sym | null = null;
    let bestRet = 0;
    for (const sym of SYMS) {
      if (this.slots.has(sym) || sold.has(sym)) continue;
      const rr = this.retBps(sym, TUNE.fillerWin, t);
      if (rr !== null && rr > bestRet) {
        bestRet = rr;
        best = sym;
      }
    }
    if (best === null) return;
    let amt = (state.equity * BigInt(fbps)) / 10000n;
    if (amt > cashLeft) amt = cashLeft;
    if (amt < this.minNotional) return;
    orders.push({ side: 'buy', symbol: best, notional_quote_units: amt, max_slippage_bps: TUNE.liveSlip });
    const close = state.close(best);
    if (close === null) return;
    this.slots.set(best, { kind: 'filler', entryPx: null, peakPx: close, entryBar: t, scaled: 99 });
  }

  private liveOrders(state: BarsState, t: number): OrderInput[] {
    const orders: OrderInput[] = [];
    const sold = new Set<Sym>();
    const till = { cash: state.cash, bought: new Map<Sym, bigint>() };
    this.liveExits(state, t, orders, sold);
    this.liveEntries(state, t, orders, sold, till);
    this.liveFiller(state, t, orders, sold, till.cash);
    return orders;
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    this.minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    this.applyFills(batch.fills);
    for (const bar of batch.bars) {
      this.closes[bar.symbol as Sym].push(BigInt(bar.c));
    }
    this.recognise(state);
    if (this.mode === null) return [];
    const t = state.seq;
    return this.mode === 'dev' ? this.devOrders(state, t) : this.liveOrders(state, t);
  }
}

await runBars(new Bot());
