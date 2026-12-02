import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import {
	Financial_Record_Type,
	Order_Status,
	Order_Type,
	Side,
} from "../generated/prisma/client.js";
import configData from "../../../shared/config.mjs";

const mockMarkPrices = new Map<string, number>();
const mockAssets = [
	{ id: "asset-btc", symbol: "BTC", name: "bitcoin" },
	{ id: "asset-eth", symbol: "ETH", name: "ethereum" },
	{ id: "asset-sol", symbol: "SOL", name: "solana" },
];
let mockSeededUsers: Array<any> = [];
let mockOpenOrders: Array<any> = [];
const mockDbPortfolios = new Map<string, any>();
const mockDbFinancialRecords = new Map<string, Array<any>>();
const mockDbPositions = new Map<string, any>();
const dbRecordedCalls: Array<{ op: string; args: any[] }> = [];

const noOp = () => Promise.resolve(null);

mock.module("../database.js", {
	namedExports: {
		default: {},
		getAssetsFromDB: async () => mockAssets,
		getOpenOrdersByAssetFromDB: async (asset: { id: string }) =>
			mockOpenOrders.filter((o) => o.assetId === asset.id),
		getUsersWithPositionsFromDB: async () => mockSeededUsers,
		getPortfolioRecordFromDB: async (userId: string) => mockDbPortfolios.get(userId) ?? null,
		getFinancialRecordsByUserFromDB: async (userId: string) =>
			mockDbFinancialRecords.get(userId) ?? [],
		getUserPortfolioFromDB: async (userId: string) => {
			const user = mockSeededUsers.find((u) => u.id === userId);
			if (!user) return null;
			return {
				...user,
				portfolio: mockDbPortfolios.get(userId) ?? null,
				orders: mockOpenOrders.filter((o) => o.userId === userId),
				financial_records: mockDbFinancialRecords.get(userId) ?? [],
			};
		},
		userExistsInDB: async (userId: string) => mockSeededUsers.some((u) => u.id === userId),
		getUserTradeHistoryFromDB: async () => [],
		pushToDatabase: async (actions: Array<() => Promise<any>>) => {
			for (const fn of actions) {
				await fn();
			}
		},
		addOrderToDB: (order: any) => {
			dbRecordedCalls.push({ op: "addOrderToDB", args: [order] });
			return Promise.resolve(order);
		},
		updateOrderInDB: (order: any) => {
			dbRecordedCalls.push({ op: "updateOrderInDB", args: [order] });
			return Promise.resolve(order);
		},
		addPositionToDB: (pos: any) => {
			dbRecordedCalls.push({ op: "addPositionToDB", args: [pos] });
			mockDbPositions.set(pos.id, { ...pos });
			return Promise.resolve(pos);
		},
		updatePositionInDB: (pos: any) => {
			dbRecordedCalls.push({ op: "updatePositionInDB", args: [pos] });
			mockDbPositions.set(pos.id, { ...pos });
			return Promise.resolve(pos);
		},
		deletePositionFromDB: (pos: any) => {
			dbRecordedCalls.push({ op: "deletePositionFromDB", args: [pos] });
			mockDbPositions.delete(pos.id);
			return Promise.resolve(pos);
		},
		getPositionByIdFromDB: async (positionId: string) => mockDbPositions.get(positionId) ?? null,
		getClosedPositionsByUserFromDB: async (userId: string) =>
			Array.from(mockDbPositions.values()).filter((p) => p.userId === userId && p.quantity <= 0),
		ensurePortfolioInDB: async (user: any) => {
			let pf = mockDbPortfolios.get(user.id);
			if (!pf) {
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
				mockDbPortfolios.set(user.id, pf);
			}
			return pf;
		},
		syncPortfolioInDB: async (input: any) => {
			const existing = mockDbPortfolios.get(input.userId);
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
			mockDbPortfolios.set(input.userId, updated);
			return updated;
		},
		findExistingTradeFinancialRecordInDB: async (params: any) => {
			const records = mockDbFinancialRecords.get(params.userId) ?? [];
			if (params.idempotency_key) {
				return records.find((r) => r.idempotency_key === params.idempotency_key) ?? null;
			}
			return (
				records.find(
					(r) =>
						r.tradeId === params.tradeId &&
						r.userId === params.userId &&
						(params.orderId === undefined || r.orderId === params.orderId) &&
						(params.type === undefined || r.type === params.type)
				) ?? null
			);
		},
		createFinancialRecordInDB: async (record: any) => {
			const records = mockDbFinancialRecords.get(record.userId) ?? [];
			if (record.idempotency_key) {
				const existingKey = records.find((r) => r.idempotency_key === record.idempotency_key);
				if (existingKey) return null;
			}
			if (record.tradeId) {
				const existing = records.find(
					(r) =>
						r.tradeId === record.tradeId &&
						r.userId === record.userId &&
						(r.orderId ?? null) === (record.orderId ?? null) &&
						r.type === record.type
				);
				if (existing) return null;
			}
			const created = {
				id: record.id ?? `fr-${records.length + 1}`,
				...record,
				createdAt: new Date(),
			};
			records.push(created);
			mockDbFinancialRecords.set(record.userId, records);
			return created;
		},
		depositInDB: async () => null,
		addTradeToDB: (trade: any) => {
			dbRecordedCalls.push({ op: "addTradeToDB", args: [trade] });
			return Promise.resolve(trade);
		},
		appendUserBalanceInDB: (userId: string, amount: number) => {
			dbRecordedCalls.push({ op: "appendUserBalanceInDB", args: [userId, amount] });
			return Promise.resolve(null);
		},
		updateLatestCandleToDB: noOp,
		liquidateUserInDB: (userId: string) => {
			dbRecordedCalls.push({ op: "liquidateUserInDB", args: [userId] });
			return Promise.resolve(null);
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
		snapshotCandles: () => null,
		restoreCandles: () => {},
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
	calc,
	{ initializeAssets },
	{ initializeOrderbooks },
	{ getDetailedUsersState, getUser, adjustUsdc },
	{ placeOrder, checkLiquidation },
	{ getPortfolioSummary, getPortfolioPositions },
] = await Promise.all([
	import("../services/portfolioCalculationService.js"),
	import("../store/assetStore.js"),
	import("../store/orderbookStore.js"),
	import("../store/userStore.js"),
	import("../exchangeController.js"),
	import("../portfolio.js"),
]);

function closeTo(actual: number, expected: number, epsilon = 1e-8) {
	assert.ok(
		Math.abs(actual - expected) <= epsilon,
		`Expected ${actual} to be within ${epsilon} of ${expected}`
	);
}

describe("Portfolio Calculation & PnL Service (Issue #3)", () => {
	beforeEach(async () => {
		mockMarkPrices.clear();
		mockDbPortfolios.clear();
		mockDbFinancialRecords.clear();
		mockDbPositions.clear();
		dbRecordedCalls.length = 0;
		mockOpenOrders = [];
		mockSeededUsers = [
			{
				id: "maker-1",
				name: "Maker",
				username: "maker1",
				img_url: null,
				total_deposit: 1_000_000,
				usdc: 1_000_000,
				funding_unpaid: 0,
				positions: [],
			},
			{
				id: "trader-1",
				name: "Trader",
				username: "trader1",
				img_url: null,
				total_deposit: 10_000,
				usdc: 10_000,
				funding_unpaid: 0,
				positions: [],
			},
		];
		mockMarkPrices.set("asset-btc", 50000);
		mockMarkPrices.set("asset-eth", 3000);
		mockMarkPrices.set("asset-sol", 100);

		await initializeAssets();
		await initializeOrderbooks();
		await getDetailedUsersState();
	});

	describe("Linear Perpetual Position PnL & Margin Calculations", () => {
		it("calculates Long PnL accurately across multiple entry prices, mark prices, and quantities", () => {
			// Profit case: (55000 - 50000) * 0.5 = +2500
			closeTo(calc.calculatePositionUnrealizedPnl(Side.BID, 0.5, 50000, 55000), 2500);
			// Loss case: (47250 - 50000) * 2 = -5500
			closeTo(calc.calculatePositionUnrealizedPnl(Side.BID, 2, 50000, 47250), -5500);
			// Breakeven & zero quantity
			assert.equal(calc.calculatePositionUnrealizedPnl(Side.BID, 3, 120.5, 120.5), 0);
			assert.equal(calc.calculatePositionUnrealizedPnl(Side.BID, 0, 120.5, 150), 0);
		});

		it("calculates Short PnL accurately across multiple entry prices, mark prices, and quantities", () => {
			// Profit case: (3000 - 2750) * 4 = +1000
			closeTo(calc.calculatePositionUnrealizedPnl(Side.ASK, 4, 3000, 2750), 1000);
			// Loss case: (3000 - 3350) * 1.5 = -525
			closeTo(calc.calculatePositionUnrealizedPnl(Side.ASK, 1.5, 3000, 3350), -525);
			// Breakeven & zero quantity
			assert.equal(calc.calculatePositionUnrealizedPnl(Side.ASK, 5, 100, 100), 0);
			assert.equal(calc.calculatePositionUnrealizedPnl(Side.ASK, 0, 100, 80), 0);
		});

		it("computes position margins, fees, and ROE% consistently across leverage values (1x to 100x)", () => {
			for (const leverage of [1, 5, 10, 25, 100]) {
				const entryPrice = 2000;
				const markPrice = 2100;
				const quantity = 3;

				const expectedIM = (entryPrice * quantity) / leverage;
				const expectedMM = entryPrice * quantity * configData.maintainence_margin;
				const expectedTakerFee = expectedIM * configData.taker_fee;
				const expectedMakerFee = expectedIM * configData.maker_fee;
				const expectedOrderMargin = expectedIM * (1 + configData.maker_fee);

				closeTo(calc.calculatePositionInitialMargin(entryPrice, quantity, leverage), expectedIM);
				closeTo(calc.calculatePositionMaintenanceMargin(entryPrice, quantity), expectedMM);
				closeTo(calc.calculateTradingFee(entryPrice, quantity, leverage, false), expectedTakerFee);
				closeTo(calc.calculateTradingFee(entryPrice, quantity, leverage, true), expectedMakerFee);
				closeTo(calc.calculateOrderMarginWithFee(entryPrice, quantity, leverage), expectedOrderMargin);

				const details = calc.calculatePositionPnlDetails(
					{
						side: Side.BID,
						quantity,
						average_price: entryPrice,
						leverage,
						realized_pnl: 50,
					},
					markPrice
				);
				closeTo(details.unrealizedPnl!, 300);
				closeTo(details.initialMargin, expectedIM);
				closeTo(details.pnlPercentage!, (300 / expectedIM) * 100);
				assert.equal(details.realizedPnl, 50);
			}

			assert.throws(() => calc.calculatePositionInitialMargin(100, 1, 0), /Leverage/);
			assert.throws(() => calc.calculateTradingFee(100, 1, -5, false), /Leverage/);
		});

		it("computes realized PnL (gross & net after fees) for partial and full closes", () => {
			const fee = calc.calculateTradingFee(55000, 0.5, 10, false); // ((55000*0.5)/10)*0.0004 = 1.1
			const longRealized = calc.calculatePositionRealizedPnl(Side.BID, 0.5, 50000, 55000, fee);
			closeTo(longRealized.grossPnl, 2500);
			closeTo(longRealized.fee, 1.1);
			closeTo(longRealized.netPnl, 2498.9);

			const shortRealized = calc.calculatePositionRealizedPnl(Side.ASK, 2, 3000, 3200, 0.5);
			closeTo(shortRealized.grossPnl, -400);
			closeTo(shortRealized.netPnl, -400.5);
		});
	});

	describe("Account Equity, Margin, Available Balance & Financial_Record Aggregation", () => {
		it("aggregates Issue #1 Financial_Record entries for realized PnL, fees, deposits, and funding", () => {
			const records = [
				{ type: Financial_Record_Type.DEPOSIT, amount: 5000 },
				{ type: Financial_Record_Type.WITHDRAWAL, amount: -500 },
				{ type: Financial_Record_Type.TRADING_FEE, amount: -12.5 },
				{ type: Financial_Record_Type.REALIZED_PNL, amount: 420 },
				{ type: Financial_Record_Type.FUNDING, amount: -15 },
				{ type: Financial_Record_Type.FUNDING, amount: 5 },
			];

			const ledger = calc.summarizeFinancialRecords(records);
			assert.equal(ledger.totalDeposited, 5000);
			assert.equal(ledger.totalWithdrawn, 500);
			assert.equal(ledger.totalFeesPaid, 12.5);
			assert.equal(ledger.totalRealizedPnl, 420);
			assert.equal(ledger.totalFundingPaid, 15);
			assert.equal(ledger.netFunding, -10);
			// netRealizedPnl = 420 - 12.5 + (-10) = 397.5
			closeTo(ledger.netRealizedPnl, 397.5);
		});

		it("computes complete portfolio metrics consistently across Long, Short, open orders, and funding", () => {
			const positions = [
				{
					id: "p1",
					userId: "u1",
					portfolioId: "pf1",
					assetId: "asset-btc",
					side: Side.BID, // (52000 - 50000) * 1 = +2000
					average_price: 50000,
					quantity: 1,
					leverage: 10, // IM = 5000
					realized_pnl: 0,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
				{
					id: "p2",
					userId: "u1",
					portfolioId: "pf1",
					assetId: "asset-eth",
					side: Side.ASK, // (3000 - 3100) * 5 = -500
					average_price: 3000,
					quantity: 5,
					leverage: 5, // IM = 3000
					realized_pnl: 0,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
			];
			const openOrders = [
				{
					id: "o1",
					type: Order_Type.LIMIT,
					status: Order_Status.OPEN,
					side: Side.BID,
					price: 90,
					quantity: 20,
					filled_quantity: 10, // remaining = 10 -> orderMargin = (90*10)/2*(1+maker_fee) = 450
					average_filled_price: 90,
					assetId: "asset-sol",
					userId: "u1",
					leverage: 2,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
			];

			const markMap = new Map([
				["asset-btc", 52000],
				["asset-eth", 3100],
			]);
			const summary = calc.calculatePortfolioSummary({
				balance: 12000,
				totalDeposit: 10000,
				unpaidFunding: 50,
				positions,
				openOrders,
				financialRecords: [
					{ type: Financial_Record_Type.REALIZED_PNL, amount: 250 },
					{ type: Financial_Record_Type.TRADING_FEE, amount: -10 },
				],
				resolveMarkPrice: (id) => markMap.get(id) ?? null,
			});

			// Unrealized = +2000 - 500 = +1500
			// Total Equity = 12000 + 1500 - 50 = 13450
			// Used Margin = 5000 + 3000 + 450 = 8450
			// Available Balance = 13450 - 8450 = 5000
			// Realized PnL from ledger = 250 - 10 = 240
			closeTo(summary.unrealizedPnl, 1500);
			closeTo(summary.totalEquity, 13450);
			closeTo(summary.usedMargin, 8450);
			closeTo(summary.availableBalance, 5000);
			closeTo(summary.realizedPnl, 240);
			assert.equal(summary.totalFeesPaid, 10);
		});
	});

	describe("Integration with Trading Engine, Liquidation & Issue #2 Portfolio APIs", () => {
		it("matches Long open -> partial reduce -> full close and keeps equity, margin, and realized PnL consistent", async () => {
			// Maker posts ASK 2 SOL @ 100
			await placeOrder(
				{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-sol", price: 100, quantity: 2, leverage: 5 },
				"maker-1"
			);

			// Trader opens LONG 2 SOL @ 100 with 5x leverage
			// Taker fee = ((100 * 2) / 5) * 0.0004 = 0.016
			await placeOrder(
				{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-sol", quantity: 2, leverage: 5 },
				"trader-1"
			);

			let trader = getUser("trader-1");
			const openFee = (100 * 2) / 5 * configData.taker_fee; // 0.016
			closeTo(trader.usdc, 10000 - openFee);
			closeTo(trader.initialMargin, 40); // (100 * 2) / 5

			// Mark price moves to 115 => Unrealized PnL = (115 - 100) * 2 = +30
			mockMarkPrices.set("asset-sol", 115);
			let summary = await getPortfolioSummary("trader-1");
			let positions = await getPortfolioPositions("trader-1");
			closeTo(summary.unrealizedPnl, 30);
			closeTo(summary.usedMargin, 40);
			closeTo(summary.totalEquity, 10000 - openFee + 30);
			closeTo(summary.availableBalance, 10000 - openFee + 30 - 40);
			assert.equal(positions.length, 1);
			closeTo(positions[0].unrealizedPnl!, 30);
			closeTo(positions[0].pnlPercentage!, (30 / 40) * 100); // 75% ROE

			// Maker posts BID 1 SOL @ 120 and BID 1 SOL @ 110
			await placeOrder(
				{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-sol", price: 120, quantity: 1, leverage: 5 },
				"maker-1"
			);
			// Trader partially closes 1 SOL @ 120 (realized profit = +20, taker fee = ((120*1)/5)*0.0004 = 0.0096)
			await placeOrder(
				{ type: Order_Type.MARKET, side: Side.ASK, assetId: "asset-sol", quantity: 1, leverage: 5 },
				"trader-1"
			);

			const partialFee = ((120 * 1) / 5) * configData.taker_fee;
			trader = getUser("trader-1");
			closeTo(trader.usdc, 10000 - openFee - partialFee + 20);
			closeTo(trader.initialMargin, 20); // 1 SOL remaining @ 100, 5x
			assert.equal(trader.positions.get("asset-sol")?.realized_pnl, 20);

			positions = await getPortfolioPositions("trader-1");
			assert.equal(positions.length, 1);
			assert.equal(positions[0].quantity, 1);
			closeTo(positions[0].realizedPnl, 20);
			closeTo(positions[0].unrealizedPnl!, 15); // 1 * (115 - 100)

			// Full close remaining 1 SOL @ 110 (realized profit = +10, taker fee = ((110*1)/5)*0.0004 = 0.0088)
			await placeOrder(
				{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-sol", price: 110, quantity: 1, leverage: 5 },
				"maker-1"
			);
			await placeOrder(
				{ type: Order_Type.MARKET, side: Side.ASK, assetId: "asset-sol", quantity: 1, leverage: 5 },
				"trader-1"
			);

			const closeFee = ((110 * 1) / 5) * configData.taker_fee;
			summary = await getPortfolioSummary("trader-1");
			positions = await getPortfolioPositions("trader-1");
			assert.equal(positions.length, 0);
			closeTo(summary.usedMargin, 0);
			closeTo(summary.unrealizedPnl, 0);
			closeTo(summary.realizedPnl, 30 - openFee - partialFee - closeFee);
			closeTo(summary.availableBalance, summary.totalEquity);
		});

		it("handles Short position flip (Short -> Long) and triggers liquidation when equity drops below maintenance margin", async () => {
			// Maker posts BID 2 ETH @ 3000 -> Trader shorts 2 ETH @ 3000 (10x => IM = 600, MM = 30)
			await placeOrder(
				{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-eth", price: 3000, quantity: 2, leverage: 10 },
				"maker-1"
			);
			await placeOrder(
				{ type: Order_Type.MARKET, side: Side.ASK, assetId: "asset-eth", quantity: 2, leverage: 10 },
				"trader-1"
			);

			// Maker posts ASK 3 ETH @ 2800 -> Trader buys 3 ETH @ 2800 (closes 2 short for +400, opens 1 long @ 2800)
			await placeOrder(
				{ type: Order_Type.LIMIT, side: Side.ASK, assetId: "asset-eth", price: 2800, quantity: 3, leverage: 10 },
				"maker-1"
			);
			await placeOrder(
				{ type: Order_Type.MARKET, side: Side.BID, assetId: "asset-eth", quantity: 3, leverage: 10 },
				"trader-1"
			);

			const flipped = getUser("trader-1").positions.get("asset-eth")!;
			assert.equal(flipped.side, Side.BID);
			assert.equal(flipped.quantity, 1);
			assert.equal(flipped.average_price, 2800);
			assert.equal(flipped.realized_pnl, 0);

			// Healthy check: mark price = 2800 => no liquidation
			await checkLiquidation();
			assert.ok(getUser("trader-1").positions.has("asset-eth"));

			// Place liquidity for liquidation market sell & drop equity below maintenance margin
			await placeOrder(
				{ type: Order_Type.LIMIT, side: Side.BID, assetId: "asset-eth", price: 100, quantity: 2, leverage: 1 },
				"maker-1"
			);
			mockMarkPrices.set("asset-eth", 100); // loss = -2700; reduce usdc via store helper to breach MM
			const trader = getUser("trader-1");
			adjustUsdc(trader as any, trader.usdc - 2700); // equity = 2700 + (100 - 2800) = 0 < MM (14)
			await checkLiquidation();

			assert.equal(getUser("trader-1").positions.size, 0);
			assert.equal(getUser("trader-1").usdc, 0);
		});
	});
});
