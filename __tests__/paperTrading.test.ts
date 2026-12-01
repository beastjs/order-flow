import {
  MAINT_MARGIN,
  STARTING_BALANCE,
  TAKER_FEE,
  closePosition,
  estimateNetClosePnl,
  isLiquidated,
  liquidationPrice,
  metrics,
  openPosition,
  paperStore,
  type AutoExitReason,
  type FollowUpCriterion,
} from "@/lib/paper/paper";

describe("paper position math", () => {
  it("sizes a leveraged position from margin", () => {
    const p = openPosition("AAPL-USDT-SWAP", "up", 100, 10, 200);
    expect(p.size).toBeCloseTo(5); // $1,000 notional / $200
    expect(p.openFee).toBeCloseTo(1000 * TAKER_FEE);
  });

  it("long gains when price rises, short gains when it falls", () => {
    const long = openPosition("X", "up", 100, 10, 200);
    const short = openPosition("X", "down", 100, 10, 200);
    expect(metrics(long, 210).pnl).toBeCloseTo(50);
    expect(metrics(short, 210).pnl).toBeCloseTo(-50);
    expect(metrics(short, 190).pnl).toBeCloseTo(50);
  });

  it("puts liquidation where equity meets maintenance margin", () => {
    for (const side of ["up", "down"] as const) {
      const p = openPosition("X", side, 100, 20, 200);
      const liq = liquidationPrice(p);
      const equity = p.margin - p.openFee + (side === "up" ? 1 : -1) * (liq - p.entry) * p.size;
      expect(equity).toBeCloseTo(p.size * liq * MAINT_MARGIN, 6);
      expect(side === "up" ? liq < 200 : liq > 200).toBe(true);
      expect(isLiquidated(p, side === "up" ? liq - 0.01 : liq + 0.01)).toBe(true);
      expect(isLiquidated(p, 200)).toBe(false);
    }
  });

  it("1× long is effectively never liquidated", () => {
    expect(liquidationPrice(openPosition("X", "up", 100, 1, 200))).toBeLessThan(2);
  });

  it("caps a liquidation loss at margin plus the opening fee", () => {
    const p = openPosition("X", "up", 100, 50, 200);
    expect(closePosition(p, 150, true).realized).toBeCloseTo(-(100 + 5000 * TAKER_FEE));
  });

  it("estimates the paper settlement at the bid for long positions and ask for short positions", () => {
    const quote = { bid: 103, ask: 104, mark: 110 };
    const long = openPosition("X", "up", 100, 2, 100);
    const short = openPosition("X", "down", 100, 2, 100);
    expect(estimateNetClosePnl(long, quote, "paper")).toBeCloseTo(closePosition(long, quote.bid).realized);
    expect(estimateNetClosePnl(short, quote, "paper")).toBeCloseTo(closePosition(short, quote.ask).realized);
    expect(estimateNetClosePnl(long, { mark: 110 }, "paper")).toBeNull();
    expect(estimateNetClosePnl(long, { bid: 51, mark: 49 }, "paper")).toBeCloseTo(closePosition(long, 51, true).realized);
  });

  it("uses the recorded OKX taker fee and signed funding for personal positions", () => {
    const position = { ...openPosition("X", "up", 100, 2, 100), openFee: 0.2 };
    const quote = { bid: 110, ask: 112, mark: 115 };
    expect(estimateNetClosePnl(position, quote, "personal", -1.5)).toBeCloseTo(18.08);
    expect(estimateNetClosePnl({ ...position, side: "down" }, quote, "personal", 1.5)).toBeCloseTo(-22.924);
    expect(estimateNetClosePnl(position, quote, "live")).toBeCloseTo(19.58);
    expect(estimateNetClosePnl(position, { bid: 10 }, "live")).toBeCloseTo(-100.2);
  });

  const followUpCases: {
    name: string; criteria?: FollowUpCriterion[]; exit: number; liquidated?: boolean; reason?: AutoExitReason; matches: boolean;
  }[] = [
    { name: "fees turn a flat price into a net loss", criteria: ["NL"], exit: 999, matches: true },
    { name: "net profit on a manual close", criteria: ["NP"], exit: 1001, matches: true },
    { name: "break-even is neither profit nor loss", criteria: ["NL", "NP"], exit: 1000, matches: false },
    { name: "manual close can match at break-even", criteria: ["CL"], exit: 1000, matches: true },
    { name: "net profit alone does not match a take-profit criterion", criteria: ["TP"], exit: 1001, matches: false },
    { name: "individual take profit matches TP", criteria: ["TP"], exit: 1001, reason: "take_profit", matches: true },
    { name: "total take profit matches TP", criteria: ["TP"], exit: 1001, reason: "total_take_profit", matches: true },
    { name: "stop loss matches either selected reason", criteria: ["NP", "SL"], exit: 998, reason: "stop_loss", matches: true },
    { name: "total stop loss matches SL", criteria: ["SL"], exit: 998, reason: "total_stop_loss", matches: true },
    { name: "a loss on liquidation is not a stop-loss exit", criteria: ["SL"], exit: 998, liquidated: true, matches: false },
    { name: "liquidation matches LQ", criteria: ["LQ"], exit: 998, liquidated: true, matches: true },
    { name: "an automatic exit is not manual", criteria: ["CL"], exit: 1001, reason: "take_profit", matches: false },
    { name: "empty criteria match any exit", criteria: [], exit: 1000, matches: true },
    { name: "legacy orders match any exit", exit: 1000, matches: true },
  ];
  it.each(followUpCases)("$name", ({ criteria, exit, liquidated, reason, matches }) => {
    const instId = "BTC-USDT-SWAP";
    const position = {
      ...openPosition(instId, "up", 100, 2, 999), size: 1, openFee: 0.5,
      followUpOrder: { instId, side: "up" as const, margin: 50, leverage: 2, exitTargets: { stopLoss: null, takeProfit: null }, criteria },
    };
    expect(closePosition(position, exit, liquidated, 10, reason).followUpResult).toEqual({ status: matches ? "pending" : "skipped" });
  });
});

describe("paper store", () => {
  beforeEach(() => paperStore.reset());

  it("queues a cross-asset follow-up after total TP and processes it once", () => {
    const instId = "BTC-USDT-SWAP";
    const destination = "ETH-USDT-SWAP";
    const exitTargets = { stopLoss: -10, takeProfit: 25 };
    paperStore.open(instId, "up", 100, 2, 100);
    paperStore.setTotalExitTargets({ stopLoss: null, takeProfit: 8 });
    const openedAt = paperStore.get().positions[instId].openedAt;
    expect(paperStore.setFollowUpOrder(instId, openedAt, { instId: destination, side: "down", margin: 200, leverage: 3, exitTargets, criteria: ["TP"] })).toBeNull();
    paperStore.checkTotalExitTargets(() => ({ bid: 105, ask: 106, mark: 105 }));

    const pending = paperStore.get().pendingFollowUps![0];
    expect(paperStore.get().history[0].followUpResult).toEqual({ status: "pending" });
    paperStore.completeFollowUp(pending, { entry: 99 });
    const completed = paperStore.get();
    paperStore.completeFollowUp(pending, { entry: 100 });
    expect(paperStore.get()).toBe(completed);
    expect(completed.positions[destination]).toMatchObject({ side: "down", margin: 200, leverage: 3, entry: 99, exitTargets });
    expect(completed.positions[destination].followUpOrder).toBeUndefined();
    expect(completed.history[0].followUpResult).toEqual({ status: "opened" });
    expect(completed.balance).toBeCloseTo(STARTING_BALANCE + completed.history[0].realized - 200 - 600 * TAKER_FEE);
  });

  it("removes a follow-up from the source before it closes", () => {
    const instId = "BTC-USDT-SWAP";
    paperStore.open(instId, "up", 100, 2, 100);
    const openedAt = paperStore.get().positions[instId].openedAt;
    paperStore.setFollowUpOrder(instId, openedAt, { instId, side: "up", margin: 50, leverage: 2, exitTargets: { stopLoss: null, takeProfit: null } });
    expect(paperStore.setFollowUpOrder(instId, openedAt, null)).toBeNull();
    expect(paperStore.close(instId, 102)?.followUpResult).toBeUndefined();
    expect(paperStore.get().pendingFollowUps).toBeUndefined();
  });

  it("keeps a nonmatching close in history without queueing the follow-up", () => {
    const instId = "BTC-USDT-SWAP";
    paperStore.open(instId, "up", 100, 2, 100);
    const openedAt = paperStore.get().positions[instId].openedAt;
    paperStore.setFollowUpOrder(instId, openedAt, { instId, side: "up", margin: 50, leverage: 2, exitTargets: { stopLoss: null, takeProfit: null }, criteria: ["SL"] });
    paperStore.close(instId, 99);
    expect(paperStore.get().history[0].followUpResult).toEqual({ status: "skipped" });
    expect(paperStore.get().pendingFollowUps).toBeUndefined();
  });

  it("checks total targets against the full basket at market after fees", () => {
    paperStore.open("LONG", "up", 100, 2, 100);
    paperStore.open("SHORT", "down", 100, 2, 100);
    expect(paperStore.setTotalExitTargets({ stopLoss: 0, takeProfit: 20 })).toMatch(/negative/);
    expect(paperStore.setTotalExitTargets({ stopLoss: null, takeProfit: 20 })).toBeNull();

    const long = { bid: 114, ask: 115, mark: 110 };
    const short = { bid: 103, ask: 104, mark: 103 };
    paperStore.checkTotalExitTargets((id) => id === "LONG" ? long : undefined);
    paperStore.checkTotalExitTargets((id) => id === "LONG" ? long : short);
    expect(paperStore.get().history).toHaveLength(0);

    expect(paperStore.setTotalExitTargets({ stopLoss: null, takeProfit: 15 })).toBeNull();
    const check = () => paperStore.checkTotalExitTargets((id) => id === "LONG" ? long : short);
    check();
    check();
    const { balance, positions, history, totalExitTargets } = paperStore.get();
    expect(positions).toEqual({});
    expect(totalExitTargets).toBeUndefined();
    expect(history).toMatchObject([
      { instId: "LONG", exit: 114, autoExitReason: "total_take_profit" },
      { instId: "SHORT", exit: 104, autoExitReason: "total_take_profit" },
    ]);
    expect(balance).toBeCloseTo(STARTING_BALANCE + history[0].realized + history[1].realized);
  });

  it("disarms total targets once the last position closes manually", () => {
    paperStore.open("X", "up", 100, 2, 100);
    paperStore.setTotalExitTargets({ stopLoss: -15, takeProfit: null });
    paperStore.close("X", 100);
    expect(paperStore.get().totalExitTargets).toBeUndefined();
  });

  it("round trip moves the balance by exactly the realized PnL", () => {
    expect(paperStore.open("X", "up", 500, 10, 100)).toBeNull();
    expect(paperStore.get().balance).toBeCloseTo(STARTING_BALANCE - 500 - 5000 * TAKER_FEE);
    const fill = paperStore.close("X", 102)!;
    // +$100 move on $5,000 notional, minus fees both ways
    expect(fill.realized).toBeCloseTo(100 - 5000 * TAKER_FEE - 5100 * TAKER_FEE);
    expect(paperStore.get().balance).toBeCloseTo(STARTING_BALANCE + fill.realized);
    expect(paperStore.get().history).toHaveLength(1);
  });

  it("rejects a second position, oversize margin, and missing price", () => {
    expect(paperStore.open("X", "up", 20_000, 2, 100)).toMatch(/balance/);
    expect(paperStore.open("X", "up", 100, 2, 0)).toMatch(/price/);
    expect(paperStore.open("X", "up", 100, 2, 100)).toBeNull();
    expect(paperStore.open("X", "down", 100, 2, 100)).toMatch(/Close/);
  });

  it("liquidation forfeits margin and the opening fee", () => {
    paperStore.open("X", "up", 1000, 10, 100);
    const fill = paperStore.close("X", 90, true)!;
    expect(paperStore.get().balance).toBeCloseTo(STARTING_BALANCE - 1000 - 10_000 * TAKER_FEE);
    expect(paperStore.get().balance).toBeCloseTo(STARTING_BALANCE + fill.realized);
  });
});
