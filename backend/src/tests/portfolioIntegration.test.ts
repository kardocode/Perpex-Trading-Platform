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
						(r.type === Financial_Record_Type.TRADING_FEE ||
							r.type === Financial_Record_Type.REALIZED_PNL)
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
	{ getDetailedUsersState, getUser, adjustUsdc },
	{
		placeOrder,
		executeOrderCancellation,
		cancelAllUserOrders,
		executeDeposit,
		processExecutedTrade,
		closePortfolioPosition,
		checkLiquidation,
	},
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
		closeTo(
			tradeHistory.reduce((sum, item) => sum + (item.realizedPnl ?? 0), 0),
			60
		);
		assert.equal(tradeHistory.filter((item) => item.realizedPnl === null).length, 2);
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

	it("updates portfolio, margins, fees, and financial records across SHORT open -> increase -> partial close -> full close", async () => {
		// 1. Maker posts BID 2 SOL @ 120 and BID 2 SOL @ 90
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-sol", price: 120, quantity: 2, leverage: 4 },
			"maker-1"
		);
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-sol", price: 90, quantity: 2, leverage: 4 },
			"maker-1"
		);

		// 2. Open SHORT 2 SOL @ 120 (4x)
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.ASK, assetId: "asset-sol", quantity: 2, leverage: 4 },
			"trader-1"
		);
		const openFee = ((120 * 2) / 4) * configData.taker_fee;
		let pos = getUser("trader-1").positions.get("asset-sol")!;
		assert.equal(pos.side, Side.ASK);
		assert.equal(pos.quantity, 2);
		closeTo(pos.average_price, 120);

		// 3. Increase SHORT 2 more SOL @ 90 (4x) => total 4 SOL @ avg 105
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.ASK, assetId: "asset-sol", quantity: 2, leverage: 4 },
			"trader-1"
		);
		const addFee = ((90 * 2) / 4) * configData.taker_fee;
		pos = getUser("trader-1").positions.get("asset-sol")!;
		assert.equal(pos.quantity, 4);
		closeTo(pos.average_price, 105);

		// 4. Partial close 1 SOL @ 95 => profit = (105 - 95) * 1 = +10
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-sol", price: 95, quantity: 1, leverage: 4 },
			"maker-1"
		);
		const partialRes = await fetch(`${baseUrl}/api/portfolio/positions/${pos.id}/close`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: makeAuthCookie("trader-1"),
			},
			body: JSON.stringify({ quantity: 1, type: Order_Type.MARKET }),
		});
		assert.equal(partialRes.status, 200);
		const partialFee = ((95 * 1) / 4) * configData.taker_fee;
		assert.equal(getUser("trader-1").positions.get("asset-sol")?.quantity, 3);
		closeTo(getUser("trader-1").positions.get("asset-sol")!.realized_pnl, 10);

		// 5. Full close remaining 3 SOL @ 110 => loss = (105 - 110) * 3 = -15
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-sol", price: 110, quantity: 3, leverage: 4 },
			"maker-1"
		);
		const fullRes = await fetch(`${baseUrl}/api/portfolio/positions/${pos.id}/close`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: makeAuthCookie("trader-1"),
			},
			body: JSON.stringify({ type: Order_Type.MARKET }),
		});
		assert.equal(fullRes.status, 200);
		const fullBody = await fullRes.json();
		assert.equal(fullBody.order.status, Order_Status.FILLED);
		assert.equal(fullBody.order.filled_quantity, 3);

		const fullFee = ((110 * 3) / 4) * configData.taker_fee;
		const totalFees = openFee + addFee + partialFee + fullFee;
		const netRealized = 10 - 15 - totalFees;

		assert.equal((await getPortfolioPositions("trader-1")).length, 0);
		const closed = await getClosedPortfolioPositions("trader-1");
		assert.equal(closed.length, 1);
		assert.equal(closed[0].id, pos.id);
		assert.equal(closed[0].side, "SHORT");
		assert.equal(closed[0].quantity, 0);
		closeTo(closed[0].entryPrice, 105);
		closeTo(closed[0].realizedPnl, -5);

		const pf = db.portfolios.get("trader-1")!;
		closeTo(pf.account_balance, 10_000 + netRealized);
		closeTo(pf.available_balance, 10_000 + netRealized);
		closeTo(pf.locked_margin, 0);
		closeTo(pf.total_fees_paid, totalFees);
		closeTo(pf.realized_pnl, netRealized);
	});

	it("handles SHORT -> LONG position reversal while preserving closed SHORT history", async () => {
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-eth", price: 3000, quantity: 2, leverage: 10 },
			"maker-1"
		);
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.ASK, assetId: "asset-eth", quantity: 2, leverage: 10 },
			"trader-1"
		);
		const shortId = getUser("trader-1").positions.get("asset-eth")!.id;
		const openFee = ((3000 * 2) / 10) * configData.taker_fee;

		// Buy 5 ETH @ 2800 => closes SHORT 2 ETH (+400) and opens LONG 3 ETH @ 2800
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-eth", price: 2800, quantity: 5, leverage: 10 },
			"maker-1"
		);
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-eth", quantity: 5, leverage: 10 },
			"trader-1"
		);
		const flipFee = ((2800 * 5) / 10) * configData.taker_fee;

		const newLong = getUser("trader-1").positions.get("asset-eth")!;
		assert.notEqual(newLong.id, shortId);
		assert.equal(newLong.side, Side.BID);
		assert.equal(newLong.quantity, 3);
		assert.equal(newLong.average_price, 2800);

		const closed = await getClosedPortfolioPositions("trader-1");
		assert.equal(closed.length, 1);
		assert.equal(closed[0].id, shortId);
		assert.equal(closed[0].side, "SHORT");
		assert.equal(closed[0].quantity, 0);
		closeTo(closed[0].realizedPnl, 400);

		const pf = db.portfolios.get("trader-1")!;
		closeTo(pf.account_balance, 10_000 + 400 - openFee - flipFee);
		closeTo(pf.locked_margin, (2800 * 3) / 10);
		closeTo(pf.realized_pnl, 400 - openFee - flipFee);
	});

	it("allows fully-margined users to close/reduce and safely flip within released margin, while blocking concurrent double-close", async () => {
		// Create a user with exact $1000.4 balance (IM = 1000 + open taker fee = 0.4 => avail = 0 after open)
		db.users.set("tight-trader", {
			id: "tight-trader",
			name: "Tight Trader",
			username: "tight",
			img_url: null,
			total_deposit: 1000.4,
			usdc: 1000.4,
			funding_unpaid: 0,
		});
		await getDetailedUsersState();

		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-eth", price: 3000, quantity: 1, leverage: 3 },
			"maker-1"
		);
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-eth", quantity: 1, leverage: 3 },
			"tight-trader"
		);
		const pos = getUser("tight-trader").positions.get("asset-eth")!;
		assert.ok(db.portfolios.get("tight-trader")!.available_balance <= 1e-9);

		// Maker provides bid liquidity for closing
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-eth", price: 3000, quantity: 2, leverage: 3 },
			"maker-1"
		);

		// Concurrent double-close: fire two full close requests simultaneously!
		const [res1, res2] = await Promise.all([
			fetch(`${baseUrl}/api/portfolio/positions/${pos.id}/close`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: makeAuthCookie("tight-trader"),
				},
				body: JSON.stringify({ type: Order_Type.MARKET }),
			}),
			fetch(`${baseUrl}/api/portfolio/positions/${pos.id}/close`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: makeAuthCookie("tight-trader"),
				},
				body: JSON.stringify({ type: Order_Type.MARKET }),
			}),
		]);
		const statuses = [res1.status, res2.status].sort();
		assert.deepEqual(statuses, [200, 400]);
		// Must NOT open an opposite short position!
		assert.equal(getUser("tight-trader").positions.size, 0);
		assert.equal((await getClosedPortfolioPositions("tight-trader")).length, 1);
		closeTo(db.portfolios.get("tight-trader")!.locked_margin, 0);
		assert.ok(db.portfolios.get("tight-trader")!.available_balance > 999);

		// Verify flip margin check uses released margin on trader-1 (balance 10000):
		// Open LONG 20 SOL @ 100 with 1x (IM = 2000, avail ~ 8000) -> flip ASK 105 SOL @ 100 (needs 8500 IM for excess 85, avail 8000 + released 2000 = 10000 >= 8500 -> succeeds!)
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-sol", price: 100, quantity: 20, leverage: 1 },
			"maker-1"
		);
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-sol", quantity: 20, leverage: 1 },
			"trader-1"
		);
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-sol", price: 100, quantity: 150, leverage: 1 },
			"maker-1"
		);
		// Excess 130 SOL @ 100 (1x) = 13000 > avail (~8000) + released (2000) = 10000 -> rejected!
		await assert.rejects(
			() =>
				placeOrder(
					{ type: Order_Type.MARKET, side: Side.ASK, assetId: "asset-sol", quantity: 150, leverage: 1 },
					"trader-1"
				),
			/enough margin/
		);
		// Excess 85 SOL @ 100 (1x) = 8500 <= 10000 -> succeeds!
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.ASK, assetId: "asset-sol", quantity: 105, leverage: 1 },
			"trader-1"
		);
		assert.equal(getUser("trader-1").positions.get("asset-sol")?.side, Side.ASK);
		assert.equal(getUser("trader-1").positions.get("asset-sol")?.quantity, 85);
	});

	it("handles multi-fill matching, partial-fill liquidity checks, and LIMIT position close orders", async () => {
		// Maker posts 2 ASK SOL @ 100 and 2 ASK SOL @ 110
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-sol", price: 100, quantity: 2, leverage: 5 },
			"maker-1"
		);
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-sol", price: 110, quantity: 2, leverage: 5 },
			"maker-1"
		);

		// Trader-1 buys 3 SOL (fills 2 @ 100 + 1 @ 110 => avg 103.3333..., leaving 1 SOL @ 110 on book)
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-sol", quantity: 3, leverage: 5 },
			"trader-1"
		);
		const pos = getUser("trader-1").positions.get("asset-sol")!;
		assert.equal(pos.quantity, 3);
		closeTo(pos.average_price, (2 * 100 + 1 * 110) / 3);

		// Trader-2 tries to market buy 2 SOL when only 1 SOL remains on the partially filled order -> must reject 422!
		await assert.rejects(
			() =>
				placeOrder(
					{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-sol", quantity: 2, leverage: 5 },
					"trader-2"
				),
			/not enough liquidity/
		);

		// Trader-1 places a resting LIMIT close order for 1 SOL @ 105 via close endpoint (inside maker's 110 ask)
		const limitCloseRes = await fetch(`${baseUrl}/api/portfolio/positions/${pos.id}/close`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: makeAuthCookie("trader-1"),
			},
			body: JSON.stringify({ quantity: 1, type: Order_Type.LIMIT, price: 105 }),
		});
		assert.equal(limitCloseRes.status, 200);
		const limitCloseBody = await limitCloseRes.json();
		assert.equal(limitCloseBody.order.status, Order_Status.OPEN);
		assert.equal(getUser("trader-1").orders.size, 1);

		// Maker-1 hits that resting LIMIT close order (105 < 110) with a MARKET BID 1 SOL -> reduces Trader-1 position to 2
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-sol", quantity: 1, leverage: 5 },
			"maker-1"
		);
		assert.equal(getUser("trader-1").orders.size, 0);
		assert.equal(getUser("trader-1").positions.get("asset-sol")?.quantity, 2);
		closeTo(
			getUser("trader-1").positions.get("asset-sol")!.realized_pnl,
			105 - (2 * 100 + 1 * 110) / 3
		);
	});

	it("tracks deposits/withdrawals in Portfolio and rejects withdrawing locked margin, and preserves liquidated positions", async () => {
		// Deposit +2000 to trader-1
		await executeDeposit("trader-1", 2000);
		let pf = db.portfolios.get("trader-1")!;
		closeTo(pf.account_balance, 12_000);
		closeTo(pf.total_deposited, 12_000);

		// Open LONG 1 BTC @ 50000 with 5x => locked IM = 10,000, available ~ 2,000
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-btc", price: 50000, quantity: 1, leverage: 5 },
			"maker-1"
		);
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-btc", quantity: 1, leverage: 5 },
			"trader-1"
		);

		// Trying to withdraw 5000 (exceeding ~2000 available) must fail with 422
		await assert.rejects(() => executeDeposit("trader-1", -5000), /available balance/i);

		// Withdrawing 1000 succeeds
		await executeDeposit("trader-1", -1000);
		pf = db.portfolios.get("trader-1")!;
		closeTo(pf.total_withdrawn, 1000);

		// Trigger liquidation on trader-1: drop mark price so equity < MM
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-btc", price: 40000, quantity: 1, leverage: 1 },
			"maker-1"
		);
		mockMarkPrices.set("asset-btc", 38000); // loss = -12000, balance ~ 11000 => equity < 0 < MM (250)
		await checkLiquidation();

		assert.equal(getUser("trader-1").positions.size, 0);
		assert.equal(getUser("trader-1").usdc, 0);
		const closedAfterLiq = await getClosedPortfolioPositions("trader-1");
		assert.equal(closedAfterLiq.length, 1);
		assert.equal(closedAfterLiq[0].quantity, 0);
		closeTo(closedAfterLiq[0].realizedPnl, -10_000);
		assert.ok(
			db.financialRecords.some(
				(r) => r.userId === "trader-1" && r.type === Financial_Record_Type.LIQUIDATION
			)
		);
	});

	it("supports Idempotency-Key replays on position closure and batch/idempotent order cancellation", async () => {
		// Open LONG 2 SOL @ 100
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-sol", price: 100, quantity: 2, leverage: 5 },
			"maker-1"
		);
		await placeOrder(
			{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-sol", quantity: 2, leverage: 5 },
			"trader-1"
		);
		await placeOrder(
			{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-sol", price: 105, quantity: 5, leverage: 5 },
			"maker-1"
		);
		const pos = getUser("trader-1").positions.get("asset-sol")!;

		// Idempotent partial close with same Idempotency-Key replays cleanly without double closing
		const key1 = "idemp-partial-1";
		const res1 = await fetch(`${baseUrl}/api/portfolio/positions/${pos.id}/close`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Idempotency-Key": key1,
				Cookie: makeAuthCookie("trader-1"),
			},
			body: JSON.stringify({ quantity: 1 }),
		});
		assert.equal(res1.status, 200);
		assert.equal(getUser("trader-1").positions.get("asset-sol")?.quantity, 1);

		const res1Replay = await fetch(`${baseUrl}/api/portfolio/positions/${pos.id}/close`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Idempotency-Key": key1,
				Cookie: makeAuthCookie("trader-1"),
			},
			body: JSON.stringify({ quantity: 1 }),
		});
		assert.equal(res1Replay.status, 200);
		assert.equal(getUser("trader-1").positions.get("asset-sol")?.quantity, 1);

		// Idempotent full close succeeds once and replays 200 even after position reaches quantity 0
		const key2 = "idemp-full-2";
		const full1 = await fetch(`${baseUrl}/api/portfolio/positions/${pos.id}/close`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Idempotency-Key": key2,
				Cookie: makeAuthCookie("trader-1"),
			},
			body: JSON.stringify({}),
		});
		assert.equal(full1.status, 200);
		assert.equal(getUser("trader-1").positions.size, 0);

		const fullReplay = await fetch(`${baseUrl}/api/portfolio/positions/${pos.id}/close`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Idempotency-Key": key2,
				Cookie: makeAuthCookie("trader-1"),
			},
			body: JSON.stringify({}),
		});
		assert.equal(fullReplay.status, 200);
		assert.equal(getUser("trader-1").positions.size, 0);

		// Cancel 12 open orders (> CANCEL_BATCH_SIZE) cleanly & handle non-existent/already-cancelled IDs idempotently
		for (let i = 0; i < 12; i++) {
			await placeOrder(
				{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-sol", price: 120 + i, quantity: 1, leverage: 2 },
				"maker-1"
			);
		}
		const maker = getUser("maker-1");
		const makerOrderIds = Array.from(maker.orders.keys());
		assert.ok(makerOrderIds.length >= 12);

		await executeOrderCancellation("maker-1", "non-existent-order-id");
		await cancelAllUserOrders("maker-1");
		assert.equal(maker.orders.size, 0);
		closeTo(maker.orderMargin, 0);
		await executeOrderCancellation("maker-1", makerOrderIds[0]);
	});
});
