import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";
import {
	Financial_Record_Type,
	Order_Status,
	Order_Type,
	Side,
} from "../generated/prisma/client.js";
import configData from "../../../shared/config.mjs";

const TEST_SECRET = "test-portfolio-integration-secret";
process.env.AUTHSECRET = TEST_SECRET;

type DbState = {
	users: Map<string, any>;
	portfolios: Map<string, any>; // keyed by userId
	positions: Map<string, any>; // keyed by positionId
	orders: Map<string, any>; // keyed by orderId
	trades: Map<string, any>; // keyed by tradeId
	financialRecords: Array<any>;
	candles: Map<string, any>;
};

const mockAssets = [
	{ id: "asset-btc", symbol: "BTC", name: "bitcoin" },
	{ id: "asset-eth", symbol: "ETH", name: "ethereum" },
	{ id: "asset-sol", symbol: "SOL", name: "solana" },
];
const mockMarkPrices = new Map<string, number>();

let db: DbState = createEmptyDb();
let failOnNextDbOp: { matchOp?: string; error: Error } | null = null;
let opCounter = 0;

function createEmptyDb(): DbState {
	return {
		users: new Map(),
		portfolios: new Map(),
		positions: new Map(),
		orders: new Map(),
		trades: new Map(),
		financialRecords: [],
		candles: new Map(),
	};
}

function cloneDbState(state: DbState): DbState {
	return {
		users: new Map(Array.from(state.users.entries()).map(([k, v]) => [k, { ...v }])),
		portfolios: new Map(Array.from(state.portfolios.entries()).map(([k, v]) => [k, { ...v }])),
		positions: new Map(Array.from(state.positions.entries()).map(([k, v]) => [k, { ...v }])),
		orders: new Map(Array.from(state.orders.entries()).map(([k, v]) => [k, { ...v }])),
		trades: new Map(Array.from(state.trades.entries()).map(([k, v]) => [k, { ...v }])),
		financialRecords: state.financialRecords.map((r) => ({ ...r })),
		candles: new Map(Array.from(state.candles.entries()).map(([k, v]) => [k, { ...v }])),
	};
}

function maybeFail(opName: string) {
	if (failOnNextDbOp && (!failOnNextDbOp.matchOp || failOnNextDbOp.matchOp === opName)) {
		const err = failOnNextDbOp.error;
		failOnNextDbOp = null;
		throw err;
	}
}

function findPortfolioById(state: DbState, portfolioId: string) {
	for (const pf of state.portfolios.values()) {
		if (pf.id === portfolioId) return pf;
	}
	return null;
}

function makeAuthCookie(userId: string): string {
	const token = jwt.sign({ id: userId }, TEST_SECRET, { expiresIn: "1h" });
	return `token=${token}`;
}

function closeTo(actual: number, expected: number, epsilon = 1e-8) {
	assert.ok(
		Math.abs(actual - expected) <= epsilon,
		`Expected ${actual} to be within ${epsilon} of ${expected}`
	);
}

// Active transactional DB handle (points to staged clone during pushToDatabase)
let activeDb: DbState = db;

mock.module("../database.js", {
	namedExports: {
		default: {},
		getAssetsFromDB: async () => mockAssets,
		getOpenOrdersByAssetFromDB: async (asset: { id: string }) =>
			Array.from(db.orders.values()).filter(
				(o) => o.assetId === asset.id && o.status === Order_Status.OPEN
			),
		getAllOpenOrdersFromDB: async () =>
			Array.from(db.orders.values()).filter((o) => o.status === Order_Status.OPEN),
		getUsersWithPositionsFromDB: async () =>
			Array.from(db.users.values()).map((u) => ({
				...u,
				positions: Array.from(db.positions.values()).filter(
					(p) => p.userId === u.id && p.quantity > 0
				),
				portfolio: db.portfolios.get(u.id) ?? null,
			})),
		getPortfolioRecordFromDB: async (userId: string) => db.portfolios.get(userId) ?? null,
		getFinancialRecordsByUserFromDB: async (userId: string) =>
			db.financialRecords
				.filter((r) => r.userId === userId)
				.slice()
				.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
		getUserPortfolioFromDB: async (userId: string) => {
			const user = db.users.get(userId);
			if (!user) return null;
			return {
				...user,
				portfolio: db.portfolios.get(userId) ?? null,
				positions: Array.from(db.positions.values()).filter((p) => p.userId === userId),
				orders: Array.from(db.orders.values()).filter(
					(o) => o.userId === userId && o.status === Order_Status.OPEN
				),
				financial_records: db.financialRecords.filter((r) => r.userId === userId),
			};
		},
		userExistsInDB: async (userId: string) => db.users.has(userId),
		getUserTradeHistoryFromDB: async (userId: string, options?: any) => {
			const filtered = Array.from(db.trades.values())
				.filter((t) => {
					const involves = t.buyerId === userId || t.sellerId === userId;
					const matchesAsset = options?.assetId ? t.assetId === options.assetId : true;
					return involves && matchesAsset;
				})
				.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
			const offset = options?.offset ?? 0;
			const limit = options?.limit ?? 50;
			return filtered.slice(offset, offset + limit).map((t) => ({
				...t,
				asset: {
					symbol: mockAssets.find((a) => a.id === t.assetId)?.symbol ?? t.assetId,
				},
				financial_records: db.financialRecords.filter(
					(r) =>
						r.tradeId === t.id &&
						r.userId === userId &&
						r.type === Financial_Record_Type.TRADING_FEE
				),
			}));
		},
		getPositionByIdFromDB: async (positionId: string) => db.positions.get(positionId) ?? null,
		getClosedPositionsByUserFromDB: async (userId: string, options?: any) =>
			Array.from(db.positions.values())
				.filter(
					(p) =>
						p.userId === userId &&
						p.quantity <= 0 &&
						(!options?.assetId || p.assetId === options.assetId)
				)
				.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime()),
		getLatestCandleFromDB: async () => null,
		pushToDatabase: async (actions: Array<(tx: any) => Promise<any>>) => {
			if (actions.length === 0) return;
			const staged = cloneDbState(db);
			const prevActive = activeDb;
			activeDb = staged;
			try {
				for (const fn of actions) {
					await fn(staged);
				}
				db = staged;
			} finally {
				activeDb = db;
				if (prevActive !== db && activeDb === db) {
					// committed
				}
			}
		},
		ensurePortfolioInDB: async (user: any) => {
			maybeFail("ensurePortfolioInDB");
			let pf = activeDb.portfolios.get(user.id);
			if (!pf) {
				if (!activeDb.users.has(user.id)) {
					throw new Error(`FK violation: User ${user.id} missing`);
				}
				pf = {
					id: user.portfolioId ?? `pf-${user.id}`,
					userId: user.id,
					account_balance: user.usdc,
					available_balance: user.usdc,
					locked_margin: 0,
					maintenance_margin: 0,
					realized_pnl: 0,
					unrealized_pnl: 0,
					total_deposited: user.total_deposit ?? 0,
					total_withdrawn: 0,
					total_fees_paid: 0,
					total_funding_paid: 0,
					createdAt: new Date(),
					updatedAt: new Date(),
				};
				activeDb.portfolios.set(user.id, pf);
			}
			return pf;
		},
		syncPortfolioInDB: async (input: any) => {
			maybeFail("syncPortfolioInDB");
			const existing = activeDb.portfolios.get(input.userId);
			const updated = existing
				? {
						...existing,
						account_balance: input.accountBalance,
						available_balance: input.availableBalance,
						locked_margin: input.lockedMargin,
						maintenance_margin: input.maintenanceMargin,
						unrealized_pnl: input.unrealizedPnl,
						realized_pnl: existing.realized_pnl + (input.realizedPnlDelta ?? 0),
						total_deposited: existing.total_deposited + (input.depositedDelta ?? 0),
						total_withdrawn: existing.total_withdrawn + (input.withdrawnDelta ?? 0),
						total_fees_paid: existing.total_fees_paid + (input.feesPaidDelta ?? 0),
						total_funding_paid: existing.total_funding_paid + (input.fundingPaidDelta ?? 0),
						updatedAt: new Date(),
				  }
				: {
						id: input.portfolioId ?? `pf-${input.userId}`,
						userId: input.userId,
						account_balance: input.accountBalance,
						available_balance: input.availableBalance,
						locked_margin: input.lockedMargin,
						maintenance_margin: input.maintenanceMargin,
						unrealized_pnl: input.unrealizedPnl,
						realized_pnl: input.realizedPnlDelta ?? 0,
						total_deposited: input.initialTotalDeposited ?? input.depositedDelta ?? 0,
						total_withdrawn: input.withdrawnDelta ?? 0,
						total_fees_paid: input.feesPaidDelta ?? 0,
						total_funding_paid: input.fundingPaidDelta ?? 0,
						createdAt: new Date(),
						updatedAt: new Date(),
				  };
			activeDb.portfolios.set(input.userId, updated);
			return updated;
		},
		findExistingTradeFinancialRecordInDB: async (params: any) => {
			if (params.idempotency_key) {
				return (
					activeDb.financialRecords.find((r) => r.idempotency_key === params.idempotency_key) ??
					null
				);
			}
			return (
				activeDb.financialRecords.find(
					(r) =>
						r.tradeId === params.tradeId &&
						r.userId === params.userId &&
						(params.orderId === undefined || r.orderId === params.orderId) &&
						(params.type === undefined || r.type === params.type)
				) ?? null
			);
		},
		createFinancialRecordInDB: async (record: any) => {
			maybeFail("createFinancialRecordInDB");
			// Enforce foreign keys like real PostgreSQL
			if (!activeDb.users.has(record.userId)) {
				throw new Error(`FK violation: User ${record.userId} missing`);
			}
			if (record.tradeId && !activeDb.trades.has(record.tradeId)) {
				throw new Error(`FK violation: Trade ${record.tradeId} missing before Financial_Record`);
			}
			if (record.orderId && !activeDb.orders.has(record.orderId)) {
				throw new Error(`FK violation: Order ${record.orderId} missing before Financial_Record`);
			}
			if (record.positionId && !activeDb.positions.has(record.positionId)) {
				throw new Error(`FK violation: Position ${record.positionId} missing before Financial_Record`);
			}

			if (record.idempotency_key) {
				const existingKey = activeDb.financialRecords.find(
					(r) => r.idempotency_key === record.idempotency_key
				);
				if (existingKey) return null;
			}

			if (record.tradeId) {
				const existing = activeDb.financialRecords.find(
					(r) =>
						r.tradeId === record.tradeId &&
						r.userId === record.userId &&
						(r.orderId ?? null) === (record.orderId ?? null) &&
						r.type === record.type
				);
				if (existing) return null;
			}

			let portfolioId = record.portfolioId;
			if (!portfolioId || !findPortfolioById(activeDb, portfolioId)) {
				const pf = activeDb.portfolios.get(record.userId);
				if (!pf) {
					throw new Error(`FK violation: Portfolio missing for ${record.userId}`);
				}
				portfolioId = pf.id;
			}

			const created = {
				id: record.id ?? `fr-${++opCounter}`,
				...record,
				portfolioId,
				createdAt: new Date(),
			};
			activeDb.financialRecords.push(created);
			return created;
		},
		addOrderToDB: async (order: any) => {
			maybeFail("addOrderToDB");
			activeDb.orders.set(order.id, { ...order });
			return order;
		},
		updateOrderInDB: async (order: any) => {
			maybeFail("updateOrderInDB");
			if (!activeDb.orders.has(order.id)) {
				throw new Error(`Order ${order.id} not found for update`);
			}
			activeDb.orders.set(order.id, { ...order });
			return order;
		},
		addTradeToDB: async (trade: any) => {
			maybeFail("addTradeToDB");
			activeDb.trades.set(trade.id, { ...trade });
			return trade;
		},
		addPositionToDB: async (pos: any) => {
			maybeFail("addPositionToDB");
			if (pos.portfolioId && !findPortfolioById(activeDb, pos.portfolioId)) {
				throw new Error(`FK violation: Portfolio ${pos.portfolioId} missing before Position`);
			}
			activeDb.positions.set(pos.id, { ...pos });
			return pos;
		},
		updatePositionInDB: async (pos: any) => {
			maybeFail("updatePositionInDB");
			if (!activeDb.positions.has(pos.id)) {
				throw new Error(`Position ${pos.id} not found for update`);
			}
			activeDb.positions.set(pos.id, { ...pos });
			return pos;
		},
		deletePositionFromDB: async (pos: any) => {
			maybeFail("deletePositionFromDB");
			activeDb.positions.delete(pos.id);
			return pos;
		},
		appendUserBalanceInDB: async (userId: string, amount: number) => {
			maybeFail("appendUserBalanceInDB");
			const user = activeDb.users.get(userId);
			if (!user) throw new Error(`User ${userId} missing`);
			user.usdc += amount;
			return user;
		},
		depositInDB: async (userId: string, amount: number) => {
			maybeFail("depositInDB");
			const user = activeDb.users.get(userId);
			if (!user) throw new Error(`User ${userId} missing`);
			user.total_deposit += amount;
			user.usdc += amount;
			return user;
		},
		updateLatestCandleToDB: async (assetId: string, resolution: string, candle: any) => {
			maybeFail("updateLatestCandleToDB");
			activeDb.candles.set(`${assetId}:${resolution}`, { ...candle });
			return candle;
		},
		liquidateUserInDB: async (userId: string) => {
			maybeFail("liquidateUserInDB");
			const user = activeDb.users.get(userId);
			if (user) {
				user.usdc = 0;
				user.funding_unpaid = 0;
			}
			return user;
		},
	},
});

mock.module("../store/priceStore.js", {
	namedExports: {
		getMarkPrice: (assetId: string) => {
			const price = mockMarkPrices.get(assetId);
			if (price === undefined) throw new Error(`mark price missing for ${assetId}`);
			return price;
		},
	},
});

const [
	{ initializeAssets },
	{ initializeLatestCandles },
	{ initializeOrderbooks, getOrderbook },
	{ getDetailedUsersState, getUser },
	{ placeOrder, executeOrderCancellation, executeDeposit, processExecutedTrade, closePortfolioPosition },
	{
		getPortfolioSummary,
		getPortfolioPositions,
		getClosedPortfolioPositions,
		getPortfolioTradeHistory,
		clearProcessedTradeLegs,
	},
	{ clearAllResponses, positionResponses, tradeResponses, accountMetricsResponses },
	{ default: portfolioRouter },
	{ default: userPositionsRouter },
	{ default: errorMiddleWare },
] = await Promise.all([
	import("../store/assetStore.js"),
	import("../store/candleStore.js"),
	import("../store/orderbookStore.js"),
	import("../store/userStore.js"),
	import("../exchangeController.js"),
	import("../portfolio.js"),
	import("../webSocket/state.js"),
	import("../controller/routes/portfolio.js"),
	import("../controller/routes/user/positions.js"),
	import("../controller/middlewares/error.js"),
]);

describe("Portfolio Integration with Matching Engine, Position Lifecycle & Financial Ledger", () => {
	let server: Server;
	let baseUrl: string;

	before(async () => {
		const app = express();
		app.use(express.json());
		app.use(cookieParser());
		app.use("/api/portfolio", portfolioRouter);
		app.use("/api/user/positions", userPositionsRouter);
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
		db = createEmptyDb();
		activeDb = db;
		failOnNextDbOp = null;
		opCounter = 0;
		mockMarkPrices.clear();
		clearAllResponses();
		clearProcessedTradeLegs();

		db.users.set("maker-1", {
			id: "maker-1",
			name: "Maker One",
			username: "maker1",
			img_url: null,
			total_deposit: 1_000_000,
			usdc: 1_000_000,
			funding_unpaid: 0,
		});
		db.users.set("trader-1", {
			id: "trader-1",
			name: "Trader One",
			username: "trader1",
			img_url: null,
			total_deposit: 10_000,
			usdc: 10_000,
			funding_unpaid: 0,
		});
		db.users.set("trader-2", {
			id: "trader-2",
			name: "Trader Two",
			username: "trader2",
			img_url: null,
			total_deposit: 10_000,
			usdc: 10_000,
			funding_unpaid: 0,
		});

		mockMarkPrices.set("asset-btc", 50000);
		mockMarkPrices.set("asset-eth", 3000);
		mockMarkPrices.set("asset-sol", 100);

		await initializeAssets();
		await initializeLatestCandles();
		await initializeOrderbooks();
		await getDetailedUsersState();
	});

	it("updates portfolio, margins, fees, and financial records across open -> increase -> partial close -> full close while preserving closed position history", async () => {
		// 1. Maker posts ASK 1 SOL @ 100 and ASK 2 SOL @ 130
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-sol", price: 100, quantity: 1, leverage: 5 },
			"maker-1"
		);
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-sol", price: 130, quantity: 2, leverage: 5 },
			"maker-1"
		);

		// 2. Open Position: Trader buys 1 SOL @ 100 (5x)
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-sol", quantity: 1, leverage: 5 },
			"trader-1"
		);
		const openFee = ((100 * 1) / 5) * configData.taker_fee; // 0.008
		let dbPf = db.portfolios.get("trader-1")!;
		assert.ok(dbPf, "Portfolio should be created/updated on trade execution");
		closeTo(dbPf.account_balance, 10_000 - openFee);
		closeTo(dbPf.locked_margin, 20);
		closeTo(dbPf.maintenance_margin, 100 * 1 * configData.maintainence_margin);
		closeTo(dbPf.total_fees_paid, openFee);
		closeTo(dbPf.realized_pnl, -openFee);
		assert.equal(db.positions.size, 2); // maker-1 short + trader-1 long
		const traderPosAfterOpen = getUser("trader-1").positions.get("asset-sol")!;
		assert.equal(traderPosAfterOpen.portfolioId, dbPf.id);
		assert.equal(traderPosAfterOpen.average_price, 100);
		assert.equal(traderPosAfterOpen.quantity, 1);

		// 3. Increase Position: Trader buys 2 more SOL @ 130 (5x) => total 3 SOL @ avg 120
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-sol", quantity: 2, leverage: 5 },
			"trader-1"
		);
		const addFee = ((130 * 2) / 5) * configData.taker_fee; // 0.0208
		const traderPosAfterAdd = getUser("trader-1").positions.get("asset-sol")!;
		assert.equal(traderPosAfterAdd.id, traderPosAfterOpen.id);
		assert.equal(traderPosAfterAdd.quantity, 3);
		closeTo(traderPosAfterAdd.average_price, 120);

		dbPf = db.portfolios.get("trader-1")!;
		closeTo(dbPf.account_balance, 10_000 - openFee - addFee);
		closeTo(dbPf.locked_margin, (120 * 3) / 5); // 72
		closeTo(dbPf.maintenance_margin, 120 * 3 * configData.maintainence_margin);
		closeTo(dbPf.total_fees_paid, openFee + addFee);

		// 4. Partial Closure: Maker posts BID 1 SOL @ 150, Trader sells 1 SOL @ 150 (profit = (150 - 120) * 1 = +30)
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-sol", price: 150, quantity: 1, leverage: 5 },
			"maker-1"
		);
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.ASK, assetId: "asset-sol", quantity: 1, leverage: 5 },
			"trader-1"
		);
		const partialCloseFee = ((150 * 1) / 5) * configData.taker_fee; // 0.012
		const traderPosAfterPartial = getUser("trader-1").positions.get("asset-sol")!;
		assert.equal(traderPosAfterPartial.quantity, 2);
		closeTo(traderPosAfterPartial.average_price, 120);
		closeTo(traderPosAfterPartial.realized_pnl, 30);

		mockMarkPrices.set("asset-sol", 140); // unrealized on remaining 2 @ 120 = +40
		const summaryAfterPartial = await getPortfolioSummary("trader-1");
		closeTo(summaryAfterPartial.balance, 10_000 - openFee - addFee - partialCloseFee + 30);
		closeTo(summaryAfterPartial.usedMargin, 48); // (120 * 2) / 5
		closeTo(summaryAfterPartial.unrealizedPnl, 40);
		closeTo(summaryAfterPartial.realizedPnl, 30 - openFee - addFee - partialCloseFee);

		// 5. Full Closure via authorized close endpoint: Maker posts BID 2 SOL @ 135, Trader closes remaining 2 SOL
		// Profit = (135 - 120) * 2 = +30
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-sol", price: 135, quantity: 2, leverage: 5 },
			"maker-1"
		);
		const closeRes = await fetch(`${baseUrl}/api/portfolio/positions/${traderPosAfterOpen.id}/close`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: makeAuthCookie("trader-1"),
			},
			body: JSON.stringify({ type: Order_Type.MARKET }),
		});
		assert.equal(closeRes.status, 200);
		const closeBody = await closeRes.json();
		assert.equal(closeBody.message, "success");
		assert.equal(closeBody.position.id, traderPosAfterOpen.id);
		assert.equal(closeBody.position.quantity, 0);
		closeTo(closeBody.position.realizedPnl, 60);
		closeTo(closeBody.portfolio.usedMargin, 0);

		const fullCloseFee = ((135 * 2) / 5) * configData.taker_fee;
		const totalFees = openFee + addFee + partialCloseFee + fullCloseFee;

		// Active positions are empty, but closed position is PRESERVED in DB!
		assert.equal((await getPortfolioPositions("trader-1")).length, 0);
		const closedHistory = await getClosedPortfolioPositions("trader-1");
		assert.equal(closedHistory.length, 1);
		assert.equal(closedHistory[0].id, traderPosAfterOpen.id);
		assert.equal(closedHistory[0].quantity, 0);
		closeTo(closedHistory[0].entryPrice, 120);
		closeTo(closedHistory[0].realizedPnl, 60);

		dbPf = db.portfolios.get("trader-1")!;
		closeTo(dbPf.account_balance, 10_000 + 60 - totalFees);
		closeTo(dbPf.available_balance, 10_000 + 60 - totalFees);
		closeTo(dbPf.locked_margin, 0);
		closeTo(dbPf.maintenance_margin, 0);
		closeTo(dbPf.unrealized_pnl, 0);
		closeTo(dbPf.total_fees_paid, totalFees);
		closeTo(dbPf.realized_pnl, 60 - totalFees);

		// Verify Financial_Record ledger entries and Trade History API
		const traderRecords = db.financialRecords.filter((r) => r.userId === "trader-1");
		const feeRecords = traderRecords.filter((r) => r.type === Financial_Record_Type.TRADING_FEE);
		const pnlRecords = traderRecords.filter((r) => r.type === Financial_Record_Type.REALIZED_PNL);
		assert.equal(feeRecords.length, 4);
		assert.equal(pnlRecords.length, 2);
		closeTo(
			pnlRecords.reduce((sum, r) => sum + r.amount, 0),
			60
		);
		closeTo(
			feeRecords.reduce((sum, r) => sum + Math.abs(r.amount), 0),
			totalFees
		);

		const tradeHistory = await getPortfolioTradeHistory("trader-1");
		assert.equal(tradeHistory.length, 4);
		assert.ok(tradeHistory.every((item) => item.fees !== null && item.fees > 0));
	});

	it("handles position reversal (LONG -> SHORT) while preserving the closed position history", async () => {
		// Maker sells 2 ETH @ 3000 -> Trader-1 opens LONG 2 ETH @ 3000 (10x)
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-eth", price: 3000, quantity: 2, leverage: 10 },
			"maker-1"
		);
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-eth", quantity: 2, leverage: 10 },
			"trader-1"
		);
		const originalPositionId = getUser("trader-1").positions.get("asset-eth")!.id;
		const openFee = ((3000 * 2) / 10) * configData.taker_fee;

		// Maker bids 5 ETH @ 3200 -> Trader-1 sells 5 ETH @ 3200
		// Closes LONG 2 ETH for +400 realized PnL, opens SHORT 3 ETH @ 3200
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-eth", price: 3200, quantity: 5, leverage: 10 },
			"maker-1"
		);
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.ASK, assetId: "asset-eth", quantity: 5, leverage: 10 },
			"trader-1"
		);
		const flipFee = ((3200 * 5) / 10) * configData.taker_fee;

		const newShort = getUser("trader-1").positions.get("asset-eth")!;
		assert.notEqual(newShort.id, originalPositionId);
		assert.equal(newShort.side, Side.ASK);
		assert.equal(newShort.quantity, 3);
		assert.equal(newShort.average_price, 3200);
		assert.equal(newShort.realized_pnl, 0);

		// Old position preserved as closed history
		const closed = await getClosedPortfolioPositions("trader-1");
		assert.equal(closed.length, 1);
		assert.equal(closed[0].id, originalPositionId);
		assert.equal(closed[0].side, "LONG");
		assert.equal(closed[0].quantity, 0);
		assert.equal(closed[0].entryPrice, 3000);
		closeTo(closed[0].realizedPnl, 400);

		const dbPf = db.portfolios.get("trader-1")!;
		closeTo(dbPf.account_balance, 10_000 + 400 - openFee - flipFee);
		closeTo(dbPf.locked_margin, (3200 * 3) / 10); // 960
		closeTo(dbPf.total_fees_paid, openFee + flipFee);
		closeTo(dbPf.realized_pnl, 400 - openFee - flipFee);
	});

	it("prevents duplicate financial records and double portfolio updates when the same trade is processed twice", async () => {
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-btc", price: 50000, quantity: 0.5, leverage: 10 },
			"maker-1"
		);
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-btc", quantity: 0.5, leverage: 10 },
			"trader-1"
		);

		const trade = Array.from(db.trades.values())[0];
		assert.ok(trade);
		const fee = ((50000 * 0.5) / 10) * configData.taker_fee;
		const balanceBeforeReplay = db.portfolios.get("trader-1")!.account_balance;
		const recordsBeforeReplay = db.financialRecords.filter((r) => r.userId === "trader-1").length;
		assert.equal(recordsBeforeReplay, 1);

		// Replay 1 (with matching orderId)
		const buyerOrder = Array.from(db.orders.values()).find((o) => o.userId === "trader-1")!;
		const sellerOrder = Array.from(db.orders.values()).find((o) => o.userId === "maker-1")!;

		const firstReplay = await processExecutedTrade({
			trade,
			buyerLeverage: 10,
			sellerLeverage: 10,
			buyerIsMaker: false,
			sellerIsMaker: true,
			buyerOrderId: buyerOrder.id,
			sellerOrderId: sellerOrder.id,
		});
		assert.equal(firstReplay.buyerProcessed, false);
		assert.equal(firstReplay.sellerProcessed, false);

		// Replay 2: clear in-memory processed trade cache (simulating server restart) and replay again!
		clearProcessedTradeLegs();
		const secondReplay = await processExecutedTrade({
			trade,
			buyerLeverage: 10,
			sellerLeverage: 10,
			buyerIsMaker: false,
			sellerIsMaker: true,
			buyerOrderId: buyerOrder.id,
			sellerOrderId: sellerOrder.id,
		});
		assert.equal(secondReplay.buyerProcessed, false);
		assert.equal(secondReplay.sellerProcessed, false);

		// Direct replay of standalone trade twice
		const syntheticTrade = {
			id: "trade-synthetic-dup",
			buyerId: "trader-2",
			sellerId: "maker-1",
			price: 100,
			quantity: 4,
			assetId: "asset-sol",
			createdAt: new Date(),
		};
		db.trades.set(syntheticTrade.id, syntheticTrade);

		const run1 = await processExecutedTrade({
			trade: syntheticTrade,
			buyerLeverage: 4,
			sellerLeverage: 4,
			buyerIsMaker: false,
			sellerIsMaker: true,
		});
		assert.equal(run1.buyerProcessed, true);

		const expectedSyntheticFee = ((100 * 4) / 4) * configData.taker_fee;
		const run2 = await processExecutedTrade({
			trade: syntheticTrade,
			buyerLeverage: 4,
			sellerLeverage: 4,
			buyerIsMaker: false,
			sellerIsMaker: true,
		});
		assert.equal(run2.buyerProcessed, false);

		clearProcessedTradeLegs();
		const run3 = await processExecutedTrade({
			trade: syntheticTrade,
			buyerLeverage: 4,
			sellerLeverage: 4,
			buyerIsMaker: false,
			sellerIsMaker: true,
		});
		assert.equal(run3.buyerProcessed, false);

		// Verify balances and record counts were never duplicated
		closeTo(db.portfolios.get("trader-1")!.account_balance, balanceBeforeReplay);
		closeTo(db.portfolios.get("trader-1")!.total_fees_paid, fee);
		assert.equal(db.financialRecords.filter((r) => r.userId === "trader-1").length, 1);

		closeTo(db.portfolios.get("trader-2")!.account_balance, 10_000 - expectedSyntheticFee);
		closeTo(db.portfolios.get("trader-2")!.total_fees_paid, expectedSyntheticFee);
		assert.equal(db.financialRecords.filter((r) => r.userId === "trader-2").length, 1);
	});

	it("rolls back in-memory state, orderbook, WS buffers, and DB on database transaction failure", async () => {
		// Setup resting liquidity from maker-1
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-sol", price: 100, quantity: 5, leverage: 5 },
			"maker-1"
		);

		const traderBefore = { ...getUser("trader-1") };
		const makerBeforeOrders = getUser("maker-1").orders.size;
		const askBookBeforeCount = getOrderbook("asset-sol").askOrderbook.orders.keys.length;
		const dbSnapshotBefore = cloneDbState(db);

		// Simulate DB failure at the end of transaction (syncPortfolioInDB)
		failOnNextDbOp = {
			matchOp: "syncPortfolioInDB",
			error: new Error("Simulated PostgreSQL transaction failure"),
		};

		await assert.rejects(
			() =>
				placeOrder(
					{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-sol", quantity: 2, leverage: 5 },
					"trader-1"
				),
			/Simulated PostgreSQL transaction failure/
		);

		// Verify DB was completely rolled back
		assert.equal(db.trades.size, dbSnapshotBefore.trades.size);
		assert.equal(db.positions.size, dbSnapshotBefore.positions.size);
		assert.equal(db.financialRecords.length, dbSnapshotBefore.financialRecords.length);
		assert.equal(db.orders.size, dbSnapshotBefore.orders.size);

		// Verify in-memory userStore, orderbookStore, and WS response queues were rolled back!
		const traderAfterFailure = getUser("trader-1");
		assert.equal(traderAfterFailure.usdc, traderBefore.usdc);
		assert.equal(traderAfterFailure.initialMargin, 0);
		assert.equal(traderAfterFailure.maintenanceMargin, 0);
		assert.equal(traderAfterFailure.positions.size, 0);
		assert.equal(getUser("maker-1").orders.size, makerBeforeOrders);
		assert.equal(getOrderbook("asset-sol").askOrderbook.orders.keys.length, askBookBeforeCount);
		const makerOrderInBook = getOrderbook("asset-sol").askOrderbook.orders.keys[0];
		assert.equal(makerOrderInBook.filled_quantity, 0);
		assert.equal(positionResponses.size, 0);
		assert.equal(tradeResponses.size, 0);
		assert.equal(accountMetricsResponses.size, 0);

		// Verify failed deposit also rolls back safely
		failOnNextDbOp = {
			matchOp: "depositInDB",
			error: new Error("Simulated deposit transaction failure"),
		};
		await assert.rejects(() => executeDeposit("trader-1", 500), /Simulated deposit transaction failure/);
		assert.equal(getUser("trader-1").usdc, 10_000);
		assert.equal(getUser("trader-1").total_deposit, 10_000);

		// Subsequent retry succeeds cleanly!
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-sol", quantity: 2, leverage: 5 },
			"trader-1"
		);
		assert.equal(getUser("trader-1").positions.get("asset-sol")?.quantity, 2);
		assert.equal(db.trades.size, 1);
	});

	it("enforces authentication and ownership on position access and position closure endpoints", async () => {
		// Create open position for trader-1
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-sol", price: 100, quantity: 3, leverage: 5 },
			"maker-1"
		);
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-sol", quantity: 3, leverage: 5 },
			"trader-1"
		);
		const trader1Pos = getUser("trader-1").positions.get("asset-sol")!;

		// Unauthenticated access -> 401
		const unauthGet = await fetch(`${baseUrl}/api/portfolio/positions/${trader1Pos.id}`);
		assert.equal(unauthGet.status, 401);
		const unauthClose = await fetch(`${baseUrl}/api/portfolio/positions/${trader1Pos.id}/close`, {
			method: "POST",
		});
		assert.equal(unauthClose.status, 401);
		const unauthUserPos = await fetch(`${baseUrl}/api/user/positions`);
		assert.equal(unauthUserPos.status, 401);

		// Cross-user access by trader-2 -> 403 Forbidden
		const crossGet = await fetch(`${baseUrl}/api/portfolio/positions/${trader1Pos.id}`, {
			headers: { Cookie: makeAuthCookie("trader-2") },
		});
		assert.equal(crossGet.status, 403);

		const crossClose = await fetch(`${baseUrl}/api/portfolio/positions/${trader1Pos.id}/close`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: makeAuthCookie("trader-2"),
			},
			body: JSON.stringify({ quantity: 1 }),
		});
		assert.equal(crossClose.status, 403);
		// trader-1's position remains untouched!
		assert.equal(getUser("trader-1").positions.get("asset-sol")?.quantity, 3);

		// Invalid close inputs -> 403/400
		const negativeClose = await fetch(`${baseUrl}/api/portfolio/positions/${trader1Pos.id}/close`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: makeAuthCookie("trader-1"),
			},
			body: JSON.stringify({ quantity: -1 }),
		});
		assert.equal(negativeClose.status, 403);

		const overClose = await fetch(`${baseUrl}/api/portfolio/positions/${trader1Pos.id}/close`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: makeAuthCookie("trader-1"),
			},
			body: JSON.stringify({ quantity: 10 }),
		});
		assert.equal(overClose.status, 400);

		// Authorized partial close by trader-1 succeeds
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-sol", price: 110, quantity: 3, leverage: 5 },
			"maker-1"
		);
		const partialClose = await fetch(`${baseUrl}/api/portfolio/positions/${trader1Pos.id}/close`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: makeAuthCookie("trader-1"),
			},
			body: JSON.stringify({ quantity: 1, type: Order_Type.MARKET }),
		});
		assert.equal(partialClose.status, 200);
		const partialCloseBody = await partialClose.json();
		assert.equal(partialCloseBody.position.id, trader1Pos.id);
		assert.equal(partialCloseBody.position.quantity, 2);
		closeTo(partialCloseBody.position.realizedPnl, 10);
		closeTo(partialCloseBody.portfolio.usedMargin, 40);
		assert.equal(getUser("trader-1").positions.get("asset-sol")?.quantity, 2);

		// Authorized GET position by owner succeeds
		const ownGet = await fetch(`${baseUrl}/api/portfolio/positions/${trader1Pos.id}`, {
			headers: { Cookie: makeAuthCookie("trader-1") },
		});
		assert.equal(ownGet.status, 200);
		const ownPosBody = await ownGet.json();
		assert.equal(ownPosBody.id, trader1Pos.id);
		assert.equal(ownPosBody.quantity, 2);
		closeTo(ownPosBody.realizedPnl, 10);

		// Missing position -> 404
		const missingRes = await fetch(`${baseUrl}/api/portfolio/positions/non-existent-pos`, {
			headers: { Cookie: makeAuthCookie("trader-1") },
		});
		assert.equal(missingRes.status, 404);
	});

	it("synchronizes Portfolio locked_margin on limit order placement/cancellation and handles self-trades accurately", async () => {
		// Place resting limit BID for 2 SOL @ 90 with 3x leverage => orderMargin = (90*2)/3 = 60
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-sol", price: 90, quantity: 2, leverage: 3 },
			"trader-1"
		);
		let dbPf = db.portfolios.get("trader-1")!;
		closeTo(dbPf.locked_margin, 60);
		closeTo(dbPf.available_balance, 10_000 - 60);

		const openOrder = Array.from(getUser("trader-1").orders.values())[0];
		assert.ok(openOrder);

		// Cancel order -> locked_margin returns to 0
		await executeOrderCancellation("trader-1", openOrder.id);
		dbPf = db.portfolios.get("trader-1")!;
		closeTo(dbPf.locked_margin, 0);
		closeTo(dbPf.available_balance, 10_000);

		// Self-trade: trader-2 posts ASK 1 SOL @ 100 (5x) and buys 1 SOL @ 100 (5x) against own resting order
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-sol", price: 100, quantity: 1, leverage: 5 },
			"trader-2"
		);
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-sol", quantity: 1, leverage: 5 },
			"trader-2"
		);

		const selfTakerFee = ((100 * 1) / 5) * configData.taker_fee;
		const pf2 = db.portfolios.get("trader-2")!;
		closeTo(pf2.total_fees_paid, selfTakerFee);
		closeTo(pf2.account_balance, 10_000 - selfTakerFee);
		assert.equal(getUser("trader-2").positions.size, 0);
		// Maker leg opened short, taker leg closed it -> closed position preserved with quantity 0
		const closedSelf = await getClosedPortfolioPositions("trader-2");
		assert.equal(closedSelf.length, 1);
		assert.equal(closedSelf[0].quantity, 0);
		// Both maker and taker legs recorded their own distinct Financial_Records on the same tradeId
		const selfRecords = db.financialRecords.filter((r) => r.userId === "trader-2");
		assert.equal(selfRecords.length, 3); // maker TRADING_FEE (0), taker REALIZED_PNL (0), taker TRADING_FEE (-selfTakerFee)
	});

	it("prevents race conditions under concurrent trade execution and allows closing when available margin is below full notional margin", async () => {
		// Maker provides asks at 100 and 120
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-sol", price: 100, quantity: 2, leverage: 5 },
			"maker-1"
		);
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-sol", price: 120, quantity: 3, leverage: 5 },
			"maker-1"
		);

		// Concurrent placeOrder calls from trader-1 updating the same position and portfolio
		await Promise.all([
			placeOrder(
				{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-sol", quantity: 2, leverage: 5 },
				"trader-1"
			),
			placeOrder(
				{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-sol", quantity: 3, leverage: 5 },
				"trader-1"
			),
		]);

		const pos = getUser("trader-1").positions.get("asset-sol")!;
		assert.equal(pos.quantity, 5);
		closeTo(pos.average_price, (2 * 100 + 3 * 120) / 5); // 112
		const expectedFees =
			(((100 * 2) / 5) + ((120 * 3) / 5)) * configData.taker_fee;
		closeTo(db.portfolios.get("trader-1")!.total_fees_paid, expectedFees);
		closeTo(db.portfolios.get("trader-1")!.account_balance, 10_000 - expectedFees);

		// Concurrent replay of the same trade must only settle once
		const concurrentTrade = {
			id: "trade-concurrent-replay",
			buyerId: "trader-2",
			sellerId: "maker-1",
			price: 100,
			quantity: 1,
			assetId: "asset-sol",
			createdAt: new Date(),
		};
		db.trades.set(concurrentTrade.id, concurrentTrade);
		const results = await Promise.all([
			processExecutedTrade({
				trade: concurrentTrade,
				buyerLeverage: 5,
				sellerLeverage: 5,
				buyerIsMaker: false,
				sellerIsMaker: true,
			}),
			processExecutedTrade({
				trade: concurrentTrade,
				buyerLeverage: 5,
				sellerLeverage: 5,
				buyerIsMaker: false,
				sellerIsMaker: true,
			}),
		]);
		const processedCount = results.filter((r) => r.buyerProcessed).length;
		assert.equal(processedCount, 1);
		assert.equal(
			db.financialRecords.filter((r) => r.tradeId === concurrentTrade.id && r.userId === "trader-2")
				.length,
			1
		);
		assert.ok(
			db.financialRecords
				.filter((r) => r.tradeId === concurrentTrade.id)
				.every((r) => typeof r.idempotency_key === "string" && r.idempotency_key.length > 0)
		);

		// Tight-margin close: trader-2 uses >90% of balance in 10x BTC position, then closes via API
		await executeDeposit("trader-2", 90_000); // ~100,000 total
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-btc", price: 50000, quantity: 18, leverage: 10 },
			"maker-1"
		);
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-btc", quantity: 18, leverage: 10 },
			"trader-2"
		);
		// IM = (50000 * 18) / 10 = 90,000; availableBalance ~ 9,964 < 90,000
		const btcPos = getUser("trader-2").positions.get("asset-btc")!;
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-btc", price: 50000, quantity: 18, leverage: 10 },
			"maker-1"
		);
		const tightCloseRes = await fetch(`${baseUrl}/api/portfolio/positions/${btcPos.id}/close`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: makeAuthCookie("trader-2"),
			},
			body: JSON.stringify({ type: Order_Type.MARKET }),
		});
		assert.equal(tightCloseRes.status, 200);
		const tightCloseBody = await tightCloseRes.json();
		assert.equal(tightCloseBody.position.quantity, 0);
		// Only the earlier 1 SOL @ 100 (5x => IM = 20) position margin remains; all 90,000 BTC margin is released
		closeTo(tightCloseBody.portfolio.usedMargin, 20);
	});
});
