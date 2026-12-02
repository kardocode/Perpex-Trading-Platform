import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";
import { Order_Status, Order_Type, Side } from "../generated/prisma/client.js";
import type { UserWithPositionsAndOpenOrders } from "../types.js";

const TEST_SECRET = "test-portfolio-auth-secret";
process.env.AUTHSECRET = TEST_SECRET;

// Mutable test doubles controlled per test case
const mockUsers = new Map<string, UserWithPositionsAndOpenOrders>();
const mockDbUsers = new Map<string, any>();
const mockDbPortfolios = new Map<string, any>();
const mockDbFinancialRecords = new Map<string, Array<any>>();
const mockDbPositions = new Map<string, any>();
const mockMarkPrices = new Map<string, number>();
const mockAssets = [
	{ id: "asset-btc", symbol: "BTC", name: "bitcoin" },
	{ id: "asset-eth", symbol: "ETH", name: "ethereum" },
	{ id: "asset-sol", symbol: "SOL", name: "solana" },
];
let mockTrades: Array<any> = [];
let mockDbError: Error | null = null;
let lastTradeHistoryCall: { userId: string; options?: any } | null = null;
let lastCloseOrderCall: { userId: string; positionId: string; options?: any; closeOrder: any } | null = null;

function createTestUser(
	id: string,
	overrides: Partial<UserWithPositionsAndOpenOrders> = {}
): UserWithPositionsAndOpenOrders {
	return {
		id,
		name: `User ${id}`,
		username: id,
		img_url: null,
		total_deposit: 0,
		usdc: 0,
		funding_unpaid: 0,
		maintenanceMargin: 0,
		initialMargin: 0,
		orderMargin: 0,
		positions: new Map(),
		orders: new Map(),
		...overrides,
	};
}

function makeAuthCookie(userId: string): string {
	const token = jwt.sign({ id: userId }, TEST_SECRET, { expiresIn: "1h" });
	return `token=${token}`;
}

function makeInvalidAuthCookie(userId: string): string {
	const token = jwt.sign({ id: userId }, "wrong-secret", { expiresIn: "1h" });
	return `token=${token}`;
}

// Register ESM module mocks before importing application modules
mock.module("../database.js", {
	namedExports: {
		default: {},
		getPortfolioRecordFromDB: async (userId: string) => {
			if (mockDbError) throw mockDbError;
			return mockDbPortfolios.get(userId) ?? null;
		},
		getFinancialRecordsByUserFromDB: async (userId: string) => {
			if (mockDbError) throw mockDbError;
			return mockDbFinancialRecords.get(userId) ?? [];
		},
		getUserPortfolioFromDB: async (userId: string) => {
			if (mockDbError) throw mockDbError;
			return mockDbUsers.get(userId) ?? null;
		},
		userExistsInDB: async (userId: string) => {
			if (mockDbError) throw mockDbError;
			return mockDbUsers.has(userId);
		},
		getPositionByIdFromDB: async (positionId: string) => {
			if (mockDbError) throw mockDbError;
			return mockDbPositions.get(positionId) ?? null;
		},
		getClosedPositionsByUserFromDB: async (userId: string, options?: any) => {
			if (mockDbError) throw mockDbError;
			return Array.from(mockDbPositions.values()).filter(
				(p) =>
					p.userId === userId &&
					p.quantity <= 0 &&
					(!options?.assetId || p.assetId === options.assetId)
			);
		},
		ensurePortfolioInDB: async (user: any) => mockDbPortfolios.get(user.id) ?? null,
		syncPortfolioInDB: async () => null,
		createFinancialRecordInDB: async () => null,
		addPositionToDB: async () => null,
		updatePositionInDB: async () => null,
		appendUserBalanceInDB: async () => null,
		getUserTradeHistoryFromDB: async (userId: string, options?: any) => {
			if (mockDbError) throw mockDbError;
			lastTradeHistoryCall = { userId, options };
			const filtered = mockTrades.filter((trade) => {
				const involvesUser = trade.buyerId === userId || trade.sellerId === userId;
				const matchesAsset = options?.assetId ? trade.assetId === options.assetId : true;
				return involvesUser && matchesAsset;
			});
			const offset = options?.offset ?? 0;
			const limit = options?.limit ?? 50;
			return filtered.slice(offset, offset + limit).map((trade) => ({
				...trade,
				financial_records: (trade.all_financial_records ?? []).filter(
					(rec: any) => rec.userId === userId && rec.type === "TRADING_FEE"
				),
			}));
		},
	},
});

mock.module("../store/userStore.js", {
	namedExports: {
		isUser: (userId: string) => mockUsers.has(userId),
		getUser: (userId: string) => {
			const user = mockUsers.get(userId);
			if (!user) throw new Error(`user with userId -> ${userId} not found.`);
			return user;
		},
		getAllUsers: () => mockUsers,
		getPositionOfUser: (user: UserWithPositionsAndOpenOrders, assetId: string) =>
			user.positions.get(assetId),
		addPositionToUser: (user: UserWithPositionsAndOpenOrders, pos: any) => {
			user.positions.set(pos.assetId, pos);
		},
		removePositionFromUser: (user: UserWithPositionsAndOpenOrders, assetId: string) => {
			user.positions.delete(assetId);
		},
		adjustInitialMargin: () => {},
		adjustMaintainanceMargin: () => {},
		adjustUsdc: () => {},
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

mock.module("../store/assetStore.js", {
	namedExports: {
		getAllAssets: () => mockAssets,
		isValidSymbol: (symbol: string) => mockAssets.some((a) => a.symbol === symbol),
		getAssetFromSymbol: (symbol: string) => {
			const asset = mockAssets.find((a) => a.symbol === symbol);
			if (!asset) throw new Error("invalid asset symbol");
			return asset;
		},
		getSymbolFromAssetId: (assetId: string) => {
			const asset = mockAssets.find((a) => a.id === assetId);
			if (!asset) throw new Error("invalid asset id");
			return asset.symbol;
		},
	},
});

let portfolioModuleRef: any = null;
mock.module("../exchangeController.js", {
	namedExports: {
		closePortfolioPosition: async (userId: string, positionId: string, options?: any) => {
			const { closeOrder } = await portfolioModuleRef.validateAndBuildClosePositionOrder(
				userId,
				positionId,
				options
			);
			lastCloseOrderCall = { userId, positionId, options, closeOrder };
			const [position, portfolio] = await Promise.all([
				portfolioModuleRef.getPortfolioPositionById(userId, positionId),
				portfolioModuleRef.getPortfolioSummary(userId),
			]);
			return { order: closeOrder, position, portfolio };
		},
	},
});

const [portfolioMod, { default: portfolioRouter }, { default: errorMiddleWare }] = await Promise.all([
	import("../portfolio.js"),
	import("../controller/routes/portfolio.js"),
	import("../controller/middlewares/error.js"),
]);
portfolioModuleRef = portfolioMod;

describe("Portfolio Backend APIs (Issue #2 aligned with Issue #1 PR #8)", () => {
	let server: Server;
	let baseUrl: string;

	before(async () => {
		const app = express();
		app.use(express.json());
		app.use(cookieParser());
		app.use("/api/portfolio", portfolioRouter);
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

	beforeEach(() => {
		mockUsers.clear();
		mockDbUsers.clear();
		mockDbPortfolios.clear();
		mockDbFinancialRecords.clear();
		mockDbPositions.clear();
		mockMarkPrices.clear();
		mockTrades = [];
		mockDbError = null;
		lastTradeHistoryCall = null;
		lastCloseOrderCall = null;
	});

	describe("Authentication Enforcement", () => {
		it("rejects unauthenticated requests across all portfolio endpoints with 401", async () => {
			for (const path of ["/api/portfolio", "/api/portfolio/positions", "/api/portfolio/history"]) {
				const res = await fetch(`${baseUrl}${path}`);
				assert.equal(res.status, 401, `Expected 401 for ${path}`);
			}
		});

		it("rejects requests with invalid JWT signature with 401", async () => {
			const res = await fetch(`${baseUrl}/api/portfolio`, {
				headers: { Cookie: makeInvalidAuthCookie("user-1") },
			});
			assert.equal(res.status, 401);
		});

		it("rejects JWT payload missing user id with 401", async () => {
			const tokenWithoutId = jwt.sign({ role: "guest" }, TEST_SECRET, { expiresIn: "1h" });
			const res = await fetch(`${baseUrl}/api/portfolio`, {
				headers: { Cookie: `token=${tokenWithoutId}` },
			});
			assert.equal(res.status, 401);
		});
	});

	describe("GET /api/portfolio", () => {
		it("returns zeroed summary for an authenticated user with empty portfolio", async () => {
			mockUsers.set("user-empty", createTestUser("user-empty"));

			const res = await fetch(`${baseUrl}/api/portfolio`, {
				headers: { Cookie: makeAuthCookie("user-empty") },
			});
			assert.equal(res.status, 200);
			assert.deepEqual(await res.json(), {
				balance: 0,
				availableBalance: 0,
				usedMargin: 0,
				totalEquity: 0,
				realizedPnl: 0,
				unrealizedPnl: 0,
				unpaidFunding: 0,
				maintenanceMargin: 0,
				totalDeposited: 0,
				totalWithdrawn: 0,
				totalFeesPaid: 0,
				totalFundingPaid: 0,
			});
		});

		it("combines live userStore positions with persisted Portfolio record fields", async () => {
			mockMarkPrices.set("asset-btc", 52000);
			mockMarkPrices.set("asset-eth", 2900);

			const positions = new Map();
			positions.set("asset-btc", {
				id: "pos-1",
				userId: "user-1",
				portfolioId: "pf-1",
				assetId: "asset-btc",
				side: Side.BID, // LONG 0.5 @ 50000 => +1000 unrealized
				average_price: 50000,
				quantity: 0.5,
				leverage: 10,
				realized_pnl: 120,
				createdAt: new Date("2026-11-01T00:00:00.000Z"),
				updatedAt: new Date("2026-11-01T00:00:00.000Z"),
			});
			positions.set("asset-eth", {
				id: "pos-2",
				userId: "user-1",
				portfolioId: "pf-1",
				assetId: "asset-eth",
				side: Side.ASK, // SHORT 2 @ 3000 => +200 unrealized
				average_price: 3000,
				quantity: 2,
				leverage: 5,
				realized_pnl: 0,
				createdAt: new Date("2026-11-01T00:00:00.000Z"),
				updatedAt: new Date("2026-11-01T00:00:00.000Z"),
			});

			mockUsers.set(
				"user-1",
				createTestUser("user-1", {
					total_deposit: 10000,
					usdc: 10500,
					funding_unpaid: 25,
					initialMargin: 3700,
					orderMargin: 300,
					maintenanceMargin: 155,
					positions,
				})
			);

			mockDbPortfolios.set("user-1", {
				id: "pf-1",
				userId: "user-1",
				account_balance: 10500,
				available_balance: 6500,
				locked_margin: 4000,
				maintenance_margin: 155,
				realized_pnl: 515,
				unrealized_pnl: 0,
				total_deposited: 12000,
				total_withdrawn: 2000,
				total_fees_paid: 12.5,
				total_funding_paid: 2.5,
				createdAt: new Date(),
				updatedAt: new Date(),
			});

			const res = await fetch(`${baseUrl}/api/portfolio`, {
				headers: { Cookie: makeAuthCookie("user-1") },
			});
			assert.equal(res.status, 200);
			const body = await res.json();

			assert.equal(body.balance, 10500);
			assert.equal(body.unrealizedPnl, 1200);
			assert.equal(body.totalEquity, 11675); // 10500 + 1200 - 25
			assert.equal(body.usedMargin, 4000); // 3700 + 300
			assert.equal(body.availableBalance, 7675); // 11675 - 4000
			assert.equal(body.realizedPnl, 515);
			assert.equal(body.unpaidFunding, 25);
			assert.equal(body.maintenanceMargin, 155);
			assert.equal(body.totalDeposited, 12000);
			assert.equal(body.totalWithdrawn, 2000);
			assert.equal(body.totalFeesPaid, 12.5);
			assert.equal(body.totalFundingPaid, 2.5);
		});

		it("falls back to PostgreSQL Portfolio, Position, and Order models when user is not in userStore", async () => {
			mockMarkPrices.set("asset-sol", 120);
			mockDbUsers.set("user-db", {
				id: "user-db",
				name: "DB User",
				username: "dbuser",
				img_url: null,
				total_deposit: 1000,
				usdc: 950,
				funding_unpaid: 0,
				portfolio: {
					id: "pf-db",
					userId: "user-db",
					account_balance: 950,
					available_balance: 750,
					locked_margin: 200,
					maintenance_margin: 2.5,
					realized_pnl: -50,
					unrealized_pnl: 0,
					total_deposited: 1000,
					total_withdrawn: 0,
					total_fees_paid: 4,
					total_funding_paid: 1,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
				positions: [
					{
						id: "pos-sol",
						userId: "user-db",
						portfolioId: "pf-db",
						assetId: "asset-sol",
						side: Side.BID,
						average_price: 100,
						quantity: 5,
						leverage: 5, // IM = (100 * 5) / 5 = 100
						realized_pnl: 0,
						createdAt: new Date(),
						updatedAt: new Date(),
					},
				],
				orders: [
					{
						id: "ord-1",
						type: Order_Type.LIMIT,
						status: Order_Status.OPEN,
						side: Side.BID,
						price: 100,
						quantity: 2,
						filled_quantity: 0,
						average_filled_price: 0,
						assetId: "asset-sol",
						userId: "user-db",
						leverage: 2, // OM = (100 * 2) / 2 = 100
						createdAt: new Date(),
						updatedAt: new Date(),
					},
				],
			});

			const res = await fetch(`${baseUrl}/api/portfolio`, {
				headers: { Cookie: makeAuthCookie("user-db") },
			});
			assert.equal(res.status, 200);
			const body = await res.json();
			assert.equal(body.balance, 950);
			assert.equal(body.unrealizedPnl, 100);
			assert.equal(body.usedMargin, 200);
			assert.equal(body.totalEquity, 1050);
			assert.equal(body.availableBalance, 850);
			assert.equal(body.realizedPnl, -50);
			assert.equal(body.totalFeesPaid, 4);
			assert.equal(body.totalFundingPaid, 1);
		});

		it("falls back to persisted Portfolio locked_margin and unrealized_pnl when mark prices are unavailable", async () => {
			mockDbUsers.set("user-pf-only", {
				id: "user-pf-only",
				name: "Portfolio Only",
				username: "pfonly",
				img_url: null,
				total_deposit: 5000,
				usdc: 5200,
				funding_unpaid: 0,
				portfolio: {
					id: "pf-only",
					userId: "user-pf-only",
					account_balance: 5200,
					available_balance: 4400,
					locked_margin: 800,
					maintenance_margin: 40,
					realized_pnl: 200,
					unrealized_pnl: 150,
					total_deposited: 5000,
					total_withdrawn: 0,
					total_fees_paid: 10,
					total_funding_paid: 0,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
				positions: [],
				orders: [],
			});

			const res = await fetch(`${baseUrl}/api/portfolio`, {
				headers: { Cookie: makeAuthCookie("user-pf-only") },
			});
			assert.equal(res.status, 200);
			const body = await res.json();
			assert.equal(body.balance, 5200);
			assert.equal(body.usedMargin, 800);
			assert.equal(body.unrealizedPnl, 150);
			assert.equal(body.totalEquity, 5350);
			assert.equal(body.availableBalance, 4550);
			assert.equal(body.realizedPnl, 200);
		});

		it("returns 404 when authenticated user does not exist", async () => {
			const res = await fetch(`${baseUrl}/api/portfolio`, {
				headers: { Cookie: makeAuthCookie("missing-user") },
			});
			assert.equal(res.status, 404);
			assert.deepEqual(await res.json(), { message: "User not found." });
		});
	});

	describe("GET /api/portfolio/positions", () => {
		it("returns empty array when user has no open positions", async () => {
			mockUsers.set("user-empty", createTestUser("user-empty"));

			const res = await fetch(`${baseUrl}/api/portfolio/positions`, {
				headers: { Cookie: makeAuthCookie("user-empty") },
			});
			assert.equal(res.status, 200);
			assert.deepEqual(await res.json(), []);
		});

		it("returns enriched LONG/SHORT positions with portfolioId, realizedPnl, markPrice, and user isolation", async () => {
			mockMarkPrices.set("asset-btc", 61000);
			// asset-eth omitted from mockMarkPrices to verify graceful null handling

			const userAPositions = new Map();
			userAPositions.set("asset-btc", {
				id: "pos-a1",
				userId: "user-a",
				portfolioId: "pf-a",
				assetId: "asset-btc",
				side: Side.BID,
				average_price: 60000,
				quantity: 1,
				leverage: 10,
				realized_pnl: 250,
				createdAt: new Date("2026-11-10T10:00:00.000Z"),
				updatedAt: new Date("2026-11-10T10:00:00.000Z"),
			});
			userAPositions.set("asset-eth", {
				id: "pos-a2",
				userId: "user-a",
				portfolioId: "pf-a",
				assetId: "asset-eth",
				side: Side.ASK,
				average_price: 3000,
				quantity: 2,
				leverage: 5,
				realized_pnl: -15,
				createdAt: new Date("2026-11-10T11:00:00.000Z"),
				updatedAt: new Date("2026-11-10T11:00:00.000Z"),
			});
			userAPositions.set("asset-sol", {
				id: "pos-a3",
				userId: "user-a",
				portfolioId: "pf-a",
				assetId: "asset-sol",
				side: Side.BID,
				average_price: 100,
				quantity: 0, // zero-quantity skipped
				leverage: 2,
				realized_pnl: 0,
				createdAt: new Date(),
				updatedAt: new Date(),
			});

			const userBPositions = new Map();
			userBPositions.set("asset-sol", {
				id: "pos-b1",
				userId: "user-b",
				portfolioId: "pf-b",
				assetId: "asset-sol",
				side: Side.BID,
				average_price: 150,
				quantity: 10,
				leverage: 3,
				realized_pnl: 0,
				createdAt: new Date("2026-11-10T12:00:00.000Z"),
				updatedAt: new Date("2026-11-10T12:00:00.000Z"),
			});

			mockUsers.set("user-a", createTestUser("user-a", { positions: userAPositions }));
			mockUsers.set("user-b", createTestUser("user-b", { positions: userBPositions }));

			const res = await fetch(`${baseUrl}/api/portfolio/positions?userId=user-b`, {
				headers: { Cookie: makeAuthCookie("user-a") },
			});
			assert.equal(res.status, 200);
			const body = await res.json();

			assert.equal(body.length, 2);
			assert.equal(body[0].portfolioId, "pf-a");
			assert.equal(body[0].symbol, "BTC");
			assert.equal(body[0].side, "LONG");
			assert.equal(body[0].quantity, 1);
			assert.equal(body[0].entryPrice, 60000);
			assert.equal(body[0].markPrice, 61000);
			assert.equal(body[0].unrealizedPnl, 1000);
			assert.equal(body[0].initialMargin, 6000); // (60000 * 1) / 10
			assert.ok(Math.abs(body[0].pnlPercentage - (1000 / 6000) * 100) < 1e-6);
			assert.equal(body[0].realizedPnl, 250);

			assert.equal(body[1].symbol, "ETH");
			assert.equal(body[1].side, "SHORT");
			assert.equal(body[1].markPrice, null);
			assert.equal(body[1].unrealizedPnl, null);
			assert.equal(body[1].pnlPercentage, null);
			assert.equal(body[1].initialMargin, 1200); // (3000 * 2) / 5
			assert.equal(body[1].realizedPnl, -15);
		});

		it("filters positions by valid symbol query and rejects invalid symbol", async () => {
			mockMarkPrices.set("asset-btc", 61000);
			const positions = new Map();
			positions.set("asset-btc", {
				id: "pos-1",
				userId: "user-1",
				portfolioId: null,
				assetId: "asset-btc",
				side: Side.BID,
				average_price: 60000,
				quantity: 1,
				leverage: 10,
				realized_pnl: 0,
				createdAt: new Date(),
				updatedAt: new Date(),
			});
			positions.set("asset-eth", {
				id: "pos-2",
				userId: "user-1",
				portfolioId: null,
				assetId: "asset-eth",
				side: Side.ASK,
				average_price: 3000,
				quantity: 2,
				leverage: 5,
				realized_pnl: 0,
				createdAt: new Date(),
				updatedAt: new Date(),
			});
			mockUsers.set("user-1", createTestUser("user-1", { positions }));

			const filteredRes = await fetch(`${baseUrl}/api/portfolio/positions?symbol=btc`, {
				headers: { Cookie: makeAuthCookie("user-1") },
			});
			assert.equal(filteredRes.status, 200);
			const filtered = await filteredRes.json();
			assert.equal(filtered.length, 1);
			assert.equal(filtered[0].symbol, "BTC");

			const invalidRes = await fetch(`${baseUrl}/api/portfolio/positions?symbol=DOGE`, {
				headers: { Cookie: makeAuthCookie("user-1") },
			});
			assert.equal(invalidRes.status, 403);
			assert.deepEqual(await invalidRes.json(), { message: "symbol is not valid." });
		});

		it("enforces ownership on single-position lookup, closed-position history, and position closure", async () => {
			mockMarkPrices.set("asset-btc", 61000);
			const userAPositions = new Map();
			userAPositions.set("asset-btc", {
				id: "pos-a1",
				userId: "user-a",
				portfolioId: "pf-a",
				assetId: "asset-btc",
				side: Side.BID,
				average_price: 60000,
				quantity: 1,
				leverage: 10,
				realized_pnl: 0,
				createdAt: new Date(),
				updatedAt: new Date(),
			});
			const userBPositions = new Map();
			userBPositions.set("asset-eth", {
				id: "pos-b1",
				userId: "user-b",
				portfolioId: "pf-b",
				assetId: "asset-eth",
				side: Side.ASK,
				average_price: 3000,
				quantity: 2,
				leverage: 5,
				realized_pnl: 0,
				createdAt: new Date(),
				updatedAt: new Date(),
			});
			mockUsers.set("user-a", createTestUser("user-a", { positions: userAPositions }));
			mockUsers.set("user-b", createTestUser("user-b", { positions: userBPositions }));
			mockDbPositions.set("pos-a-closed", {
				id: "pos-a-closed",
				userId: "user-a",
				portfolioId: "pf-a",
				assetId: "asset-btc",
				side: Side.BID,
				average_price: 58000,
				quantity: 0,
				leverage: 10,
				realized_pnl: 400,
				createdAt: new Date(),
				updatedAt: new Date(),
			});

			// Owner can view position & closed history
			const ownRes = await fetch(`${baseUrl}/api/portfolio/positions/pos-a1`, {
				headers: { Cookie: makeAuthCookie("user-a") },
			});
			assert.equal(ownRes.status, 200);
			assert.equal((await ownRes.json()).id, "pos-a1");

			const historyRes = await fetch(`${baseUrl}/api/portfolio/positions/history`, {
				headers: { Cookie: makeAuthCookie("user-a") },
			});
			assert.equal(historyRes.status, 200);
			const closedBody = await historyRes.json();
			assert.equal(closedBody.length, 1);
			assert.equal(closedBody[0].id, "pos-a-closed");
			assert.equal(closedBody[0].realizedPnl, 400);

			// User-a cannot access or close user-b's position
			const forbiddenGet = await fetch(`${baseUrl}/api/portfolio/positions/pos-b1`, {
				headers: { Cookie: makeAuthCookie("user-a") },
			});
			assert.equal(forbiddenGet.status, 403);

			const forbiddenClose = await fetch(`${baseUrl}/api/portfolio/positions/pos-b1/close`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: makeAuthCookie("user-a"),
				},
				body: JSON.stringify({ quantity: 1 }),
			});
			assert.equal(forbiddenClose.status, 403);
			assert.equal(lastCloseOrderCall, null);

			// Owner can close their own position
			const okClose = await fetch(`${baseUrl}/api/portfolio/positions/pos-a1/close`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: makeAuthCookie("user-a"),
				},
				body: JSON.stringify({ quantity: 0.5 }),
			});
			assert.equal(okClose.status, 200);
			const okCloseBody = await okClose.json();
			assert.equal(okCloseBody.message, "success");
			assert.equal(okCloseBody.position.id, "pos-a1");
			assert.ok(okCloseBody.portfolio);
			const recordedClose = lastCloseOrderCall as { userId: string; positionId: string; options?: any; closeOrder: any } | null;
			assert.equal(recordedClose?.positionId, "pos-a1");
			assert.equal(recordedClose?.closeOrder.side, Side.ASK);
			assert.equal(recordedClose?.closeOrder.quantity, 0.5);
		});
	});

	describe("GET /api/portfolio/history", () => {
		it("returns empty array when user has no executed trades", async () => {
			mockUsers.set("user-empty", createTestUser("user-empty"));

			const res = await fetch(`${baseUrl}/api/portfolio/history`, {
				headers: { Cookie: makeAuthCookie("user-empty") },
			});
			assert.equal(res.status, 200);
			assert.deepEqual(await res.json(), []);
		});

		it("returns user-isolated trade history with fees resolved from Financial_Record when available", async () => {
			mockUsers.set("user-a", createTestUser("user-a"));
			mockUsers.set("user-b", createTestUser("user-b"));

			mockTrades = [
				{
					id: "trade-1",
					buyerId: "user-a",
					sellerId: "user-b",
					price: 60500,
					quantity: 0.25,
					assetId: "asset-btc",
					createdAt: new Date("2026-11-20T12:00:00.000Z"),
					asset: { symbol: "BTC" },
					all_financial_records: [
						{ userId: "user-a", type: "TRADING_FEE", amount: -0.605 },
						{ userId: "user-b", type: "TRADING_FEE", amount: -9.999 }, // isolated to user-b
					],
				},
				{
					id: "trade-2",
					buyerId: "MARKET_MAKER",
					sellerId: "user-a",
					price: 3100,
					quantity: 1.5,
					assetId: "asset-eth",
					createdAt: new Date("2026-11-20T11:00:00.000Z"),
					asset: { symbol: "ETH" },
					all_financial_records: [], // no fee record -> null
				},
				{
					id: "trade-other",
					buyerId: "user-b",
					sellerId: "MARKET_MAKER",
					price: 150,
					quantity: 10,
					assetId: "asset-sol",
					createdAt: new Date("2026-11-20T10:00:00.000Z"),
					asset: { symbol: "SOL" },
					all_financial_records: [],
				},
			];

			const res = await fetch(`${baseUrl}/api/portfolio/history`, {
				headers: { Cookie: makeAuthCookie("user-a") },
			});
			assert.equal(res.status, 200);
			const body = await res.json();

			assert.equal(body.length, 2);
			assert.deepEqual(body[0], {
				id: "trade-1",
				assetId: "asset-btc",
				symbol: "BTC",
				side: "BUY",
				executionPrice: 60500,
				quantity: 0.25,
				fees: 0.605,
				timestamp: "2026-11-20T12:00:00.000Z",
			});
			assert.deepEqual(body[1], {
				id: "trade-2",
				assetId: "asset-eth",
				symbol: "ETH",
				side: "SELL",
				executionPrice: 3100,
				quantity: 1.5,
				fees: null,
				timestamp: "2026-11-20T11:00:00.000Z",
			});
		});

		it("validates query params, handles self-trades, missing users, and DB/Prisma errors cleanly", async () => {
			mockUsers.set("user-a", createTestUser("user-a"));

			const validRes = await fetch(`${baseUrl}/api/portfolio/history?symbol=ETH&limit=15&offset=5`, {
				headers: { Cookie: makeAuthCookie("user-a") },
			});
			assert.equal(validRes.status, 200);
			assert.deepEqual(lastTradeHistoryCall, {
				userId: "user-a",
				options: {
					assetId: "asset-eth",
					limit: 15,
					offset: 5,
				},
			});

			for (const badQuery of ["limit=0", "limit=abc", "offset=-2", "symbol=", "symbol=BTC&symbol=ETH"]) {
				const badRes = await fetch(`${baseUrl}/api/portfolio/history?${badQuery}`, {
					headers: { Cookie: makeAuthCookie("user-a") },
				});
				assert.equal(badRes.status, 403, `Expected 403 for ?${badQuery}`);
			}

			mockUsers.set("user-self", createTestUser("user-self"));
			mockTrades = [
				{
					id: "trade-self",
					buyerId: "user-self",
					sellerId: "user-self",
					price: 100,
					quantity: 2,
					assetId: "asset-sol",
					createdAt: new Date("2026-11-21T00:00:00.000Z"),
					asset: { symbol: "SOL" },
					all_financial_records: [],
				},
			];
			const selfRes = await fetch(`${baseUrl}/api/portfolio/history`, {
				headers: { Cookie: makeAuthCookie("user-self") },
			});
			assert.equal(selfRes.status, 200);
			const selfBody = await selfRes.json();
			assert.equal(selfBody.length, 2);
			assert.equal(selfBody[0].id, "trade-self:buy");
			assert.equal(selfBody[1].id, "trade-self:sell");

			const missingRes = await fetch(`${baseUrl}/api/portfolio/history`, {
				headers: { Cookie: makeAuthCookie("deleted-user") },
			});
			assert.equal(missingRes.status, 404);
			assert.deepEqual(await missingRes.json(), { message: "User not found." });

			mockDbError = new Error("Database connection lost");
			const dbErrRes = await fetch(`${baseUrl}/api/portfolio/history`, {
				headers: { Cookie: makeAuthCookie("user-a") },
			});
			assert.equal(dbErrRes.status, 500);
			assert.deepEqual(await dbErrRes.json(), { message: "Database connection lost" });

			mockDbError = Object.assign(new Error("Prisma record missing"), {
				code: "P2025",
				clientVersion: "6.11.1",
				meta: { cause: "Record" },
			});
			const prismaErrRes = await fetch(`${baseUrl}/api/portfolio/history`, {
				headers: { Cookie: makeAuthCookie("user-a") },
			});
			assert.equal(prismaErrRes.status, 400);
			assert.deepEqual(await prismaErrRes.json(), { message: "Record not found." });
		});
	});
});
