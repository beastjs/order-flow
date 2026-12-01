import { expect, it, spyOn } from "bun:test";
import { createWalletClient, custom } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { authorizeHlTrading, checkHlOrder, fetchHlExitTargets, hasHlTradingSession, hasPendingHlOrder, HlAccountNotActivatedError, hlIocLimit, reviewHlOrder, saveHlExitTargets, submitHlOrder } from "@/lib/hyperliquid/trading";

function injectedWallet(owner: ReturnType<typeof privateKeyToAccount>) {
  return createWalletClient({
    account: owner.address,
    transport: custom({
      async request({ method, params }) {
        if (method === "eth_accounts") return [owner.address];
        if (method === "eth_chainId") return "0xa4b1";
        if (method === "eth_signTypedData_v4" && Array.isArray(params)) return await owner.signTypedData(JSON.parse(params[1]));
        throw new Error(`Unexpected RPC method ${method}`);
      },
    }),
  });
}

it("rounds IOC price limits toward the quoted price at Hyperliquid ticks", () => {
  expect(hlIocLimit(1234.5, true, 3)).toBe("1240.6");
  expect(hlIocLimit(1234.5, false, 3)).toBe("1228.4");
  expect(hlIocLimit(123456.0, true, 5)).toBe("124073");
  expect(hlIocLimit(0.001, false, 3)).toBe("0.001");
});

it("checks HyperCore activation before asking for an approval signature", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const wallet = injectedWallet(owner);
  const signMock = spyOn(wallet, "signTypedData");
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(String(input)).toBe("https://api.hyperliquid.xyz/info");
    expect(JSON.parse(String(init?.body))).toEqual({ type: "userRole", user: owner.address.toLowerCase() });
    return Response.json({ role: "missing" });
  });
  try {
    await expect(authorizeHlTrading(owner.address, wallet)).rejects.toBeInstanceOf(HlAccountNotActivatedError);
    expect(signMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(hasHlTradingSession(owner.address)).toBe(false);
  } finally {
    fetchMock.mockRestore();
    signMock.mockRestore();
  }
});

it("identifies a signer mismatch in Hyperliquid's deposit error", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const other = privateKeyToAccount(generatePrivateKey());
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (String(input).endsWith("/info")) return Response.json({ role: "user" });
    return Response.json({ status: "err", response: `Must deposit before performing actions. User: ${other.address}` });
  });
  try {
    await expect(authorizeHlTrading(owner.address, injectedWallet(owner))).rejects.toThrow(/recovered a different wallet/);
    expect(hasHlTradingSession(owner.address)).toBe(false);
  } finally {
    fetchMock.mockRestore();
  }
});

it("authorizes an agent, submits the reviewed builder order, and reconciles a timed-out reduce-only close", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const wallet = injectedWallet(owner);
  const coin = "xyz:XYZ100";
  const actions: Record<string, unknown>[] = [];
  let size = "";
  let timedOut = false;
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(input).endsWith("/exchange")) {
      actions.push(body.action);
      if (body.action.type === "approveAgent") return Response.json({ status: "ok", response: { type: "default" } });
      if (timedOut) throw new Error("Connection lost");
      return Response.json({ status: "ok", response: { type: "order", data: { statuses: [{ filled: { oid: 4, avgPx: "101", totalSz: "0.5" } }] } } });
    }
    switch (body.type) {
      case "userRole": return Response.json({ role: "user" });
      case "perpDexs": return Response.json([null, { name: "abc" }, { name: "xyz" }]);
      case "meta": return Response.json({ universe: [{ name: "xyz:OTHER" }, { name: coin, szDecimals: 2 }] });
      case "l2Book": return Response.json({ coin, time: Date.now(), levels: [[{ px: "100" }], [{ px: "101" }]] });
      case "clearinghouseState": return Response.json({ assetPositions: size ? [{ position: { coin, szi: size } }] : [] });
      case "activeAssetData": return Response.json({ leverage: { type: "isolated", value: 10 }, maxTradeSzs: ["2", "2"] });
      case "orderStatus": return Response.json({ status: "order", order: { status: "filled", order: { oid: 5 } } });
      default: throw new Error(`Unexpected info type ${body.type}`);
    }
  });
  try {
    await authorizeHlTrading(owner.address, wallet);
    expect(actions[0]).toMatchObject({ type: "approveAgent", hyperliquidChain: "Mainnet", agentName: "CFX Trading" });
    const open = await reviewHlOrder(owner.address, coin, { buy: true, notional: 102 });
    expect(open).toMatchObject({ asset: 120001, buy: true, size: "1", limit: "101.5", reduceOnly: false });
    await expect(submitHlOrder(open, async () => false)).rejects.toThrow(/wallet changed/);
    expect(actions).toHaveLength(1);
    await expect(submitHlOrder(open, async () => true)).resolves.toMatchObject({ totalSz: "0.5" });
    expect(actions[1]).toMatchObject({ orders: [{ a: 120001, b: true, s: "1", p: "101.5", r: false, t: { limit: { tif: "Ioc" } } }] });

    size = "0.50";
    timedOut = true;
    const close = await reviewHlOrder(owner.address, coin, { close: true });
    expect(close).toMatchObject({ buy: false, size: "0.5", limit: "99.5", reduceOnly: true });
    await expect(submitHlOrder(close, async () => true)).rejects.toThrow(/did not confirm/);
    expect(actions[2]).toMatchObject({ orders: [{ a: 120001, b: false, s: "0.5", p: "99.5", r: true }] });
    expect(hasPendingHlOrder(owner.address, coin)).toBe(true);
    await expect(submitHlOrder(close, async () => true)).rejects.toThrow(/previous order/);
    expect(actions).toHaveLength(3);
    await expect(checkHlOrder(owner.address, coin)).resolves.toContain("#5");
    expect(hasPendingHlOrder(owner.address, coin)).toBe(false);
  } finally {
    fetchMock.mockRestore();
  }
});

it("reads, sets, edits, and removes only this app's reduce-only position triggers on a builder market", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const market = { coin: "xyz:TEST", entry: 100, size: 2, side: "up" as const };
  const actions: Record<string, unknown>[] = [];
  const orderData = { coin: "TEST", isPositionTpsl: true, isTrigger: true, reduceOnly: true, side: "A" };
  const resting = new Map<number, object>([[1, { ...orderData, oid: 1, orderType: "Stop Market", triggerPx: "80", cloid: null }]]);
  let size = "2";
  let nextOid = 2;
  type Trigger = { c: string; t: { trigger: { triggerPx: string; tpsl: "sl" | "tp" } } };
  const toResting = (order: Trigger, oid: number) => ({ ...orderData, oid, triggerPx: order.t.trigger.triggerPx,
    orderType: order.t.trigger.tpsl === "sl" ? "Stop Market" : "Take Profit Market", cloid: order.c });
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(input).endsWith("/exchange")) {
      const action = body.action;
      actions.push(action);
      if (action.type === "order") {
        const statuses = action.orders.map((order: Trigger) => {
          const oid = nextOid++;
          resting.set(oid, toResting(order, oid));
          return { resting: { oid } };
        });
        return Response.json({ status: "ok", response: { type: "order", data: { statuses } } });
      }
      if (action.type === "modify") resting.set(action.oid, toResting(action.order, action.oid));
      if (action.type === "cancel") {
        for (const { o } of action.cancels) resting.delete(o);
        return Response.json({ status: "ok", response: { type: "cancel", data: { statuses: ["success"] } } });
      }
      return Response.json({ status: "ok", response: { type: "default" } });
    }
    switch (body.type) {
      case "userRole": return Response.json({ role: "user" });
      case "perpDexs": return Response.json([null, { name: "xyz" }]);
      case "meta": return Response.json({ universe: [{ name: "TEST", szDecimals: 2 }] });
      case "l2Book": return Response.json({ coin: market.coin, time: Date.now(), levels: [[{ px: "100" }], [{ px: "101" }]] });
      case "clearinghouseState": return Response.json({ assetPositions: [{ position: { coin: "TEST", szi: size, entryPx: "100", positionValue: "200" } }] });
      case "activeAssetData": return Response.json({ leverage: { type: "isolated", value: 10 } });
      case "frontendOpenOrders":
        expect(body).toMatchObject({ user: owner.address.toLowerCase(), dex: "xyz" });
        return Response.json([...resting.values()]);
      default: throw new Error(`Unexpected info type ${body.type}`);
    }
  });
  try {
    const walletCurrent = async () => true;
    const read = () => fetchHlExitTargets(owner.address, [market]);
    const write = (stopLoss: number | null, takeProfit: number | null, wallet = walletCurrent) =>
      saveHlExitTargets(owner.address, market, { stopLoss, takeProfit }, wallet);
    await authorizeHlTrading(owner.address, injectedWallet(owner));
    expect(await read()).toEqual({ [market.coin]: { stopLoss: null, takeProfit: null } });
    await expect(write(101, 110)).rejects.toThrow(/Stop loss must be below/);
    await expect(write(90, 110, async () => false)).rejects.toThrow(/wallet changed/);
    expect(actions).toHaveLength(1);
    await write(90, 110);
    expect(actions[1]).toMatchObject({ grouping: "positionTpsl", orders: [
      { a: 110000, b: false, s: "0", r: true, t: { trigger: { triggerPx: "90", isMarket: true, tpsl: "sl" } } },
      { a: 110000, b: false, s: "0", r: true, t: { trigger: { triggerPx: "110", isMarket: true, tpsl: "tp" } } },
    ] });
    expect(await read()).toEqual({ [market.coin]: { stopLoss: 90, takeProfit: 110 } });
    await write(92, null);
    expect(actions.slice(2)).toMatchObject([
      { type: "modify", oid: 2, order: { r: true, t: { trigger: { triggerPx: "92" } } } },
      { type: "cancel", cancels: [{ a: 110000, o: 3 }] },
    ]);
    expect(resting.has(1)).toBe(true);
    expect(await read()).toEqual({ [market.coin]: { stopLoss: 92, takeProfit: null } });
    size = "1";
    await expect(write(null, null)).rejects.toThrow(/position changed/);
    await expect(reviewHlOrder(owner.address, market.coin, { close: true, expected: market })).rejects.toThrow(/position changed/);
    expect(actions).toHaveLength(4);
  } finally {
    fetchMock.mockRestore();
  }
});
