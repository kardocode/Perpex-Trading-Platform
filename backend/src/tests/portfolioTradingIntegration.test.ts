import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";
import { Order_Type, Side } from "../generated/prisma/client.js";
import configData from "../../../shared/config.mjs";

const TEST_SECRET = "test-issue5-integration-secret";
process.env.AUTHSECRET = TEST_SECRET;

// Stateful in-memory PostgreSQL simulation for end-to-end transactional testing
const mockMarkPrices = new Map<string, number>();
const mockAssets = [
	{ id: "asset-btc", symbol: "BTC", name: "bitcoin" },
	{ id: "asset-eth", symbol: "ETH", name: "ethereum" },
	{ id: "asset-sol", symbol: "SOL", name: "solana" },
];

let dbUsers = new Map<string, any>();
let dbPortfolios = new Map<string, any>();
let dbPositions = new Map<string, any>();
let dbClosedPositions: Array<any> = [];
let dbFinancialRecords: Array<any> = [];
let dbOrders = new Map<string, any>();
let dbTrades: Array<any> = [];
const txLog: string[] = [];

function resetDbState() {
	dbUsers = new Map([
		[
			"maker-1",
			{
				id: "maker-1",
				name: "Maker",
				username: "maker1",
				img_url: null,
				total_deposit: 1_000_000,
				usdc: 1_000_000,
				funding_unpaid: 0,
			},
		],
		[
			"user-a",
			{
				id: "user-a",
				name: "Alice",
				username: "alice",
				img_url: null,
				total_deposit: 10_000,
				usdc: 10_000,
				funding_unpaid: 0,
			},
		],
		[
			"user-b",
			{
				id: "user-b",
				name: "Bob",
				username: "bob",
				img_url: null,
				total_deposit: 10_000,
				usdc: 10_000,
				funding_unpaid: 0,
			},
		],
	]);
	dbPortfolios = new Map();
	dbPositions = new Map();
	dbClosedPositions = [];
	dbFinancialRecords = [];
	dbOrders = new Map();
	dbTrades = [];
	txLog.length = 0;

	mockMarkPrices.clear();
	mockMarkPrices.set("asset-btc", 50000);
	mockMarkPrices.set("asset-eth", 3000);
	mockMarkPrices.set("asset-sol", 100);
}

function makeAuthCookie(userId: string): string {
	return `token=${jwt.sign({ id: userId }, TEST_SECRET, { expiresIn: "1h" })}`;
}

function closeTo(actual: number, expected: number, epsilon = 1e-6) {
	assert.ok(
		Math.abs(actual - expected) <= epsilon,
		`Expected ${actual} to be within ${epsilon} of ${expected}`
	);
}

mock.module("../database.js", {
	namedExports: {
		default: {},
		getAssetsFromDB: async () => mockAssets,
		getOpenOrdersByAssetFromDB: async (asset: { id: string }) =>
			Array.from(dbOrders.values()).filter(
				(o) => o.assetId === asset.id && o.status === "OPEN"
			),
		getUsersWithPositionsFromDB: async () =>
			Array.from(dbUsers.values()).map((u) => ({
				...u,
				positions: Array.from(dbPositions.values()).filter((p) => p.userId === u.id),
			})),
		getPortfolioRecordFromDB: async (userId: string) => dbPortfolios.get(userId) ?? null,
		getFinancialRecordsByUserFromDB: async (userId: string) =>
			dbFinancialRecords.filter((r) => r.userId === userId),
		getUserPortfolioFromDB: async (userId: string) => {
			const user = dbUsers.get(userId);
			if (!user) return null;
			return {
				...user,
				portfolio: dbPortfolios.get(userId) ?? null,
				positions: Array.from(dbPositions.values()).filter((p) => p.userId === userId),
				orders: Array.from(dbOrders.values()).filter(
					(o) => o.userId === userId && o.status === "OPEN"
				),
				financial_records: dbFinancialRecords.filter((r) => r.userId === userId),
			};
		},
		userExistsInDB: async (userId: string) => dbUsers.has(userId),
		getUserTradeHistoryFromDB: async (userId: string, options?: any) => {
			const filtered = dbTrades
				.filter(
					(t) =>
						(t.buyerId === userId || t.sellerId === userId) &&
						(options?.assetId ? t.assetId === options.assetId : true)
				)
				.reverse();
			const offset = options?.offset ?? 0;
			const limit = options?.limit ?? 50;
			return filtered.slice(offset, offset + limit).map((t) => ({
				...t,
				asset: {
					symbol: mockAssets.find((a) => a.id === t.assetId)?.symbol ?? t.assetId,
				},
				financial_records: dbFinancialRecords.filter(
					(r) =>
						r.userId === userId &&
						r.tradeId === t.id &&
						(r.type === "TRADING_FEE" || r.type === "REALIZED_PNL")
				),
			}));
		},
		pushToDatabase: async (actions: Array<() => Promise<any>>) => {
			txLog.push("tx_begin");
			for (const fn of actions) {
				await fn();
			}
			txLog.push("tx_commit");
		},
		ensurePortfolioInDB: async (user: any, deltas?: any) => {
			txLog.push(`ensurePortfolio:${user.id}`);
			if (!dbPortfolios.has(user.id)) {
				const initialDeposited = Math.max(
					0,
					user.total_deposit - (deltas?.depositedDelta ?? 0) + (deltas?.withdrawnDelta ?? 0)
				);
				dbPortfolios.set(user.id, {
					id: `pf-${user.id}`,
					userId: user.id,
					account_balance: user.usdc,
					available_balance: user.usdc,
					locked_margin: 0,
					maintenance_margin: 0,
					realized_pnl: 0,
					unrealized_pnl: 0,
					total_deposited: initialDeposited,
					total_withdrawn: 0,
					total_fees_paid: 0,
					total_funding_paid: 0,
					createdAt: new Date(),
					updatedAt: new Date(),
				});
			}
		},
		syncPortfolioSnapshotInDB: async (user: any, snapshot: any, deltas?: any) => {
			txLog.push(`syncPortfolio:${user.id}`);
			const existing = dbPortfolios.get(user.id) ?? {
				id: `pf-${user.id}`,
				userId: user.id,
				realized_pnl: 0,
				total_fees_paid: 0,
				total_deposited: user.total_deposit,
				total_withdrawn: 0,
				total_funding_paid: 0,
				createdAt: new Date(),
			};
			const updated = {
				...existing,
				account_balance: snapshot.account_balance,
				available_balance: snapshot.available_balance,
				locked_margin: snapshot.locked_margin,
				maintenance_margin: snapshot.maintenance_margin,
				unrealized_pnl: snapshot.unrealized_pnl,
				realized_pnl: existing.realized_pnl + (deltas?.realizedPnlDelta ?? 0),
				total_fees_paid: existing.total_fees_paid + (deltas?.feesDelta ?? 0),
				total_deposited: existing.total_deposited + (deltas?.depositedDelta ?? 0),
				total_withdrawn: existing.total_withdrawn + (deltas?.withdrawnDelta ?? 0),
				total_funding_paid: existing.total_funding_paid + (deltas?.fundingDelta ?? 0),
				updatedAt: new Date(),
			};
			dbPortfolios.set(user.id, updated);
			return updated;
		},
		addFinancialRecordToDB: async (record: any) => {
			txLog.push(`addFinancialRecord:${record.type}:${record.userId}`);
			assert.ok(dbPortfolios.has(record.userId), "Portfolio must exist before Financial_Record");
			if (record.positionId) {
				assert.ok(
					dbPositions.has(record.positionId),
					"Financial_Record positionId must exist when inserted"
				);
			}
			dbFinancialRecords.push({
				id: `fr-${dbFinancialRecords.length + 1}`,
				...record,
				balance_after: record.balanceAfter,
				createdAt: new Date(),
			});
		},
		addOrderToDB: async (order: any) => {
			txLog.push(`addOrder:${order.id}`);
			dbOrders.set(order.id, { ...order });
		},
		updateOrderInDB: async (order: any) => {
			dbOrders.set(order.id, { ...order });
		},
		addTradeToDB: async (trade: any) => {
			txLog.push(`addTrade:${trade.id}`);
			dbTrades.push({ ...trade });
		},
		addPositionToDB: async (pos: any) => {
			txLog.push(`addPosition:${pos.id}`);
			assert.ok(dbPortfolios.has(pos.userId), "Portfolio must exist before Position");
			dbPositions.set(pos.id, { ...pos, portfolioId: `pf-${pos.userId}` });
		},
		updatePositionInDB: async (pos: any) => {
			const existing = dbPositions.get(pos.id);
			dbPositions.set(pos.id, { ...existing, ...pos });
		},
		deletePositionFromDB: async (pos: any) => {
			txLog.push(`deletePosition:${pos.id}`);
			dbPositions.delete(pos.id);
			// Replicate onDelete: SetNull on Financial_Record
			for (const rec of dbFinancialRecords) {
				if (rec.positionId === pos.id) rec.positionId = null;
			}
		},
		addClosedPositionToDB: async (closed: any) => {
			txLog.push(`addClosedPosition:${closed.close_type}`);
			dbClosedPositions.unshift({
				...closed,
				portfolioId: closed.portfolioId ?? `pf-${closed.userId}`,
				asset: {
					symbol: mockAssets.find((a) => a.id === closed.assetId)?.symbol ?? closed.assetId,
				},
			});
		},
		getClosedPositionsFromDB: async (userId: string, options?: any) => {
			const filtered = dbClosedPositions.filter(
				(c) =>
					c.userId === userId &&
					(options?.assetId ? c.assetId === options.assetId : true)
			);
			const offset = options?.offset ?? 0;
			const limit = options?.limit ?? 50;
			return filtered.slice(offset, offset + limit);
		},
		appendUserBalanceInDB: async (userId: string, amount: number) => {
			const u = dbUsers.get(userId);
			if (u) u.usdc += amount;
		},
		depositInDB: async (userId: string, amount: number) => {
			const u = dbUsers.get(userId);
			if (u) {
				u.total_deposit += amount;
				u.usdc += amount;
			}
		},
		updateLatestCandleToDB: async () => null,
		liquidateUserInDB: async (userId: string) => {
			const u = dbUsers.get(userId);
			if (u) {
				u.usdc = 0;
				u.funding_unpaid = 0;
			}
		},
	},
});

mock.module("../store/priceStore.js", {
	namedExports: {
		getMarkPrice: (assetId: string) => {
			const price = mockMarkPrices.get(assetId);
			if (price === undefined) throw new Error("error getting mark price.");
			return price;
		},
	},
});

mock.module("../store/candleStore.js", {
	namedExports: {
		adjustCandle: () => {},
		getLatestCandle: () => ({
			timestamp: new Date(),
			open: 100,
			high: 100,
			low: 100,
			close: 100,
			volume: 0,
		}),
	},
});

mock.module("../webSocket/utils.js", {
	namedExports: {
		addAccountMetricResponse: () => {},
		addOrderDiffResponse: () => {},
		addOrderbookDiffResponse: () => {},
		addPositionResponse: () => {},
		addTradeResponse: () => {},
		respondToSubscribers: () => {},
	},
});

const [
	{ initializeAssets },
	{ initializeOrderbooks },
	{ getDetailedUsersState, getUser },
	{ cancelAllUserOrders, executeOrderCancellation, placeOrder },
	{ default: portfolioRouter },
	{ default: closePositionRouter },
	{ default: depositRouter },
	{ default: errorMiddleWare },
] = await Promise.all([
	import("../store/assetStore.js"),
	import("../store/orderbookStore.js"),
	import("../store/userStore.js"),
	import("../exchangeController.js"),
	import("../controller/routes/portfolio.js"),
	import("../controller/routes/close_position.js"),
	import("../controller/routes/deposit.js"),
	import("../controller/middlewares/error.js"),
]);

describe("Portfolio Trading & Position Management Integration (Issue #5)", () => {
	let server: Server;
	let baseUrl: string;

	before(async () => {
		const app = express();
		app.use(express.json());
		app.use(cookieParser());
		app.use("/api/portfolio", portfolioRouter);
		app.use("/api/close-position", closePositionRouter);
		app.use("/api/deposit", depositRouter);
		app.use(errorMiddleWare);

		await new Promise<void>((resolve) => {
			server = app.listen(0, "127.0.0.1", () => {
				const addr = server.address() as AddressInfo;
				baseUrl = `http://127.0.0.1:${addr.port}`;
				resolve();
			});
		});
	});

	after(async () => {
		await new Promise<void>((resolve, reject) => {
			server.close((err) => (err ? reject(err) : resolve()));
		});
	});

	beforeEach(async () => {
		resetDbState();
		await initializeAssets();
		await initializeOrderbooks();
		await getDetailedUsersState();
	});

	it("opens, increases, partially closes, and fully closes a LONG position via API and preserves closed history", async () => {
		// Maker provides ask liquidity at 100 and 120
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-sol", price: 100, quantity: 2, leverage: 5 },
			"maker-1"
		);
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-sol", price: 120, quantity: 2, leverage: 5 },
			"maker-1"
		);

		// Alice opens Long 2 SOL @ 100 (5x)
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-sol", quantity: 2, leverage: 5 },
			"user-a"
		);
		// Alice increases Long by 2 SOL @ 120 (5x) => avg entry = (2*100 + 2*120)/4 = 110, qty = 4
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-sol", quantity: 2, leverage: 5 },
			"user-a"
		);

		let alicePos = getUser("user-a").positions.get("asset-sol")!;
		assert.equal(alicePos.quantity, 4);
		closeTo(alicePos.average_price, 110);

		const openFee1 = ((100 * 2) / 5) * configData.taker_fee;
		const openFee2 = ((120 * 2) / 5) * configData.taker_fee;
		const alicePortfolio = dbPortfolios.get("user-a");
		assert.ok(alicePortfolio, "Portfolio should be auto-synced in DB");
		closeTo(alicePortfolio.total_fees_paid, openFee1 + openFee2);
		closeTo(alicePortfolio.locked_margin, (100 * 2) / 5 + (120 * 2) / 5);

		// Maker posts bid liquidity @ 130 so Alice can close
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-sol", price: 130, quantity: 4, leverage: 5 },
			"maker-1"
		);

		// 1. Partial close 1.5 SOL via POST /api/close-position (realized PnL = 1.5 * (130 - 110) = +30)
		const partialRes = await fetch(`${baseUrl}/api/close-position`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: makeAuthCookie("user-a") },
			body: JSON.stringify({ assetId: "asset-sol", quantity: 1.5 }),
		});
		assert.equal(partialRes.status, 200);
		const partialBody = await partialRes.json();
		assert.equal(partialBody.closedQuantity, 1.5);
		assert.equal(partialBody.remainingQuantity, 2.5);
		closeTo(partialBody.realizedPnl, 30);

		// 2. Full close remaining 2.5 SOL (omit quantity) (realized PnL = 2.5 * (130 - 110) = +50)
		const fullRes = await fetch(`${baseUrl}/api/close-position`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: makeAuthCookie("user-a") },
			body: JSON.stringify({ assetId: "asset-sol" }),
		});
		assert.equal(fullRes.status, 200);
		const fullBody = await fullRes.json();
		assert.equal(fullBody.closedQuantity, 2.5);
		assert.equal(fullBody.remainingQuantity, 0);
		closeTo(fullBody.realizedPnl, 50);
		closeTo(fullBody.portfolio.realizedPnl, 80);

		// Verify closed positions preserved in history (both PARTIAL and FULL)
		const closedRes = await fetch(`${baseUrl}/api/portfolio/closed-positions`, {
			headers: { Cookie: makeAuthCookie("user-a") },
		});
		assert.equal(closedRes.status, 200);
		const closedList = await closedRes.json();
		assert.equal(closedList.length, 2);
		assert.equal(closedList[0].closeType, "FULL");
		assert.equal(closedList[0].quantity, 2.5);
		closeTo(closedList[0].realizedPnl, 50);
		assert.equal(closedList[1].closeType, "PARTIAL");
		assert.equal(closedList[1].quantity, 1.5);
		closeTo(closedList[1].realizedPnl, 30);

		// Verify Trade History includes both fees and realizedPnl from Financial_Record
		const histRes = await fetch(`${baseUrl}/api/portfolio/history`, {
			headers: { Cookie: makeAuthCookie("user-a") },
		});
		assert.equal(histRes.status, 200);
		const histList = await histRes.json();
		assert.equal(histList.length, 4);
		closeTo(histList[0].realizedPnl, 50);
		assert.ok(histList[0].fees > 0);
	});

	it("opens, increases, reduces, and closes a SHORT position and matches portfolio equity/margins", async () => {
		// Maker posts BID 2 ETH @ 3000 & BID 2 ETH @ 3200
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-eth", price: 3000, quantity: 2, leverage: 10 },
			"maker-1"
		);
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-eth", price: 3200, quantity: 2, leverage: 10 },
			"maker-1"
		);

		// Alice shorts 2 @ 3000 and 2 @ 3200 => avg entry = 3100, qty = 4, side = ASK
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.ASK, assetId: "asset-eth", quantity: 2, leverage: 10 },
			"user-a"
		);
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.ASK, assetId: "asset-eth", quantity: 2, leverage: 10 },
			"user-a"
		);

		const pos = getUser("user-a").positions.get("asset-eth")!;
		assert.equal(pos.side, Side.ASK);
		assert.equal(pos.quantity, 4);
		closeTo(pos.average_price, 3100);

		// Maker posts ASK 4 ETH @ 2900 -> Alice closes 1 (partial) then 3 (full)
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-eth", price: 2900, quantity: 4, leverage: 10 },
			"maker-1"
		);

		const res1 = await fetch(`${baseUrl}/api/close-position`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: makeAuthCookie("user-a") },
			body: JSON.stringify({ positionId: pos.id, quantity: 1 }),
		});
		assert.equal(res1.status, 200);
		const b1 = await res1.json();
		closeTo(b1.realizedPnl, 200); // 1 * (3100 - 2900)
		assert.equal(b1.remainingQuantity, 3);

		const res2 = await fetch(`${baseUrl}/api/close-position`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: makeAuthCookie("user-a") },
			body: JSON.stringify({ positionId: pos.id }),
		});
		assert.equal(res2.status, 200);
		const b2 = await res2.json();
		closeTo(b2.realizedPnl, 600); // 3 * (3100 - 2900)
		closeTo(b2.portfolio.realizedPnl, 800);
		assert.equal(b2.portfolio.usedMargin, 0);
	});

	it("enforces data integrity: blocks over-closing, cross-user modification, and duplicate close processing", async () => {
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-sol", price: 100, quantity: 2, leverage: 2 },
			"maker-1"
		);
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-sol", quantity: 2, leverage: 2 },
			"user-a"
		);
		const alicePosId = getUser("user-a").positions.get("asset-sol")!.id;

		// Maker provides bid liquidity
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-sol", price: 100, quantity: 5, leverage: 2 },
			"maker-1"
		);

		// 1. Unauthenticated -> 401
		const unauth = await fetch(`${baseUrl}/api/close-position`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ assetId: "asset-sol" }),
		});
		assert.equal(unauth.status, 401);

		// 2. Bob tries to close Alice's positionId -> 404 (strict isolation)
		const crossUser = await fetch(`${baseUrl}/api/close-position`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: makeAuthCookie("user-b") },
			body: JSON.stringify({ positionId: alicePosId }),
		});
		assert.equal(crossUser.status, 404);
		assert.equal(getUser("user-a").positions.get("asset-sol")?.quantity, 2);

		// 3. Alice tries to close more than held quantity (3 > 2) -> 422
		const overClose = await fetch(`${baseUrl}/api/close-position`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: makeAuthCookie("user-a") },
			body: JSON.stringify({ assetId: "asset-sol", quantity: 3 }),
		});
		assert.equal(overClose.status, 422);

		// 4. Alice closes with Idempotency-Key twice -> only processed once!
		const balanceBefore = getUser("user-a").usdc;
		const idemp1 = await fetch(`${baseUrl}/api/close-position`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Idempotency-Key": "close-key-123",
				Cookie: makeAuthCookie("user-a"),
			},
			body: JSON.stringify({ assetId: "asset-sol", quantity: 1 }),
		});
		assert.equal(idemp1.status, 200);
		const balanceAfterFirst = getUser("user-a").usdc;

		const idemp2 = await fetch(`${baseUrl}/api/close-position`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Idempotency-Key": "close-key-123",
				Cookie: makeAuthCookie("user-a"),
			},
			body: JSON.stringify({ assetId: "asset-sol", quantity: 1 }),
		});
		assert.equal(idemp2.status, 200);
		assert.equal(getUser("user-a").usdc, balanceAfterFirst);
		assert.equal(getUser("user-a").positions.get("asset-sol")?.quantity, 1);
		const userAClosedAfterIdemp = dbClosedPositions.filter((c) => c.userId === "user-a");
		const makerClosedAfterIdemp = dbClosedPositions.filter((c) => c.userId === "maker-1");
		assert.ok(balanceBefore !== balanceAfterFirst || userAClosedAfterIdemp.length === 1);
		assert.equal(userAClosedAfterIdemp.length, 1);
		assert.equal(makerClosedAfterIdemp.length, 1);

		// 5. Concurrent full-close requests -> serialized, only 1 succeeds and 1 fails 404
		const [c1, c2] = await Promise.all([
			fetch(`${baseUrl}/api/close-position`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Cookie: makeAuthCookie("user-a") },
				body: JSON.stringify({ assetId: "asset-sol" }),
			}),
			fetch(`${baseUrl}/api/close-position`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Cookie: makeAuthCookie("user-a") },
				body: JSON.stringify({ assetId: "asset-sol" }),
			}),
		]);
		const statuses = [c1.status, c2.status].sort();
		assert.deepEqual(statuses, [200, 404]);
		assert.equal(dbClosedPositions.filter((c) => c.userId === "user-a").length, 2);
		assert.equal(dbClosedPositions.filter((c) => c.userId === "maker-1").length, 2);
	});

	it("updates Portfolio and Financial_Record transactionally on deposits and withdrawals", async () => {
		const depRes = await fetch(`${baseUrl}/api/deposit`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: makeAuthCookie("user-a") },
			body: JSON.stringify({ amount: 500 }),
		});
		assert.equal(depRes.status, 200);

		const pf = dbPortfolios.get("user-a");
		closeTo(pf.account_balance, 10_500);
		closeTo(pf.available_balance, 10_500);
		closeTo(pf.total_deposited, 10_500);
		assert.equal(dbFinancialRecords[dbFinancialRecords.length - 1].type, "DEPOSIT");

		const withdrawRes = await fetch(`${baseUrl}/api/deposit`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: makeAuthCookie("user-a") },
			body: JSON.stringify({ amount: -200 }),
		});
		assert.equal(withdrawRes.status, 200);
		const pfAfterWithdraw = dbPortfolios.get("user-a");
		closeTo(pfAfterWithdraw.account_balance, 10_300);
		closeTo(pfAfterWithdraw.available_balance, 10_300);
		closeTo(pfAfterWithdraw.total_deposited, 10_500);
		closeTo(pfAfterWithdraw.total_withdrawn, 200);
		assert.equal(dbFinancialRecords[dbFinancialRecords.length - 1].type, "WITHDRAWAL");
	});

	it("handles idempotent and batch order cancellations safely without crashing when orders are filled or missing", async () => {
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-btc", price: 100, quantity: 2, leverage: 2 },
			"maker-1"
		);
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-eth", price: 200, quantity: 3, leverage: 2 },
			"maker-1"
		);
		const maker = getUser("maker-1");
		const initialOrderIds = Array.from(maker.orders.keys());
		assert.equal(initialOrderIds.length, 2);
		assert.ok(maker.orderMargin > 0);

		// Cancelling an already-filled or non-existent order does not throw
		await executeOrderCancellation("maker-1", "non-existent-order-id");

		// Cancelling all open orders runs transactionally and releases order margin
		await cancelAllUserOrders("maker-1");
		assert.equal(maker.orders.size, 0);
		closeTo(maker.orderMargin, 0);

		// Re-cancelling a previously cancelled order ID remains a safe no-op
		await executeOrderCancellation("maker-1", initialOrderIds[0]);
	});
});
