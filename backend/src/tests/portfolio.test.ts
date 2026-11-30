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
const mockMarkPrices = new Map<string, number>();
const mockAssets = [
	{ id: "asset-btc", symbol: "BTC", name: "bitcoin" },
	{ id: "asset-eth", symbol: "ETH", name: "ethereum" },
	{ id: "asset-sol", symbol: "SOL", name: "solana" },
];
let mockTrades: Array<any> = [];
let mockDbError: Error | null = null;
let lastTradeHistoryCall: { userId: string; options?: any } | null = null;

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
		getUserPortfolioFromDB: async (userId: string) => {
			if (mockDbError) throw mockDbError;
			return mockDbUsers.get(userId) ?? null;
		},
		userExistsInDB: async (userId: string) => {
			if (mockDbError) throw mockDbError;
			return mockDbUsers.has(userId);
		},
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
			return filtered.slice(offset, offset + limit);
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

const [{ default: portfolioRouter }, { default: errorMiddleWare }] = await Promise.all([
	import("../controller/routes/portfolio.js"),
	import("../controller/middlewares/error.js"),
]);

describe("Portfolio Backend APIs (Issue #2)", () => {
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
		mockMarkPrices.clear();
		mockTrades = [];
		mockDbError = null;
		lastTradeHistoryCall = null;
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
			const body = await res.json();
			assert.deepEqual(body, {
				balance: 0,
				availableBalance: 0,
				usedMargin: 0,
				totalEquity: 0,
				realizedPnl: 0,
				unrealizedPnl: 0,
				unpaidFunding: 0,
			});
		});

		it("calculates summary accurately with LONG and SHORT positions, margin, funding, and realized PnL", async () => {
			mockMarkPrices.set("asset-btc", 52000);
			mockMarkPrices.set("asset-eth", 2900);

			const positions = new Map();
			positions.set("asset-btc", {
				id: "pos-1",
				userId: "user-1",
				assetId: "asset-btc",
				side: Side.BID, // LONG 0.5 @ 50000 => +1000 unrealized
				average_price: 50000,
				quantity: 0.5,
				leverage: 10,
				createdAt: new Date("2026-11-01T00:00:00.000Z"),
				updatedAt: new Date("2026-11-01T00:00:00.000Z"),
			});
			positions.set("asset-eth", {
				id: "pos-2",
				userId: "user-1",
				assetId: "asset-eth",
				side: Side.ASK, // SHORT 2 @ 3000 => +200 unrealized
				average_price: 3000,
				quantity: 2,
				leverage: 5,
				createdAt: new Date("2026-11-01T00:00:00.000Z"),
				updatedAt: new Date("2026-11-01T00:00:00.000Z"),
			});

			mockUsers.set(
				"user-1",
				createTestUser("user-1", {
					total_deposit: 10000,
					usdc: 10500, // realizedPnl = +500
					funding_unpaid: 25,
					initialMargin: 3700,
					orderMargin: 300,
					positions,
				})
			);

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
			assert.equal(body.realizedPnl, 500); // 10500 - 10000
			assert.equal(body.unpaidFunding, 25);
		});

		it("falls back to database state when user is not yet cached in memory", async () => {
			mockMarkPrices.set("asset-sol", 120);
			mockDbUsers.set("user-db", {
				id: "user-db",
				name: "DB User",
				username: "dbuser",
				img_url: null,
				total_deposit: 1000,
				usdc: 950,
				funding_unpaid: 0,
				positions: [
					{
						id: "pos-sol",
						userId: "user-db",
						assetId: "asset-sol",
						side: Side.BID,
						average_price: 100,
						quantity: 5,
						leverage: 5, // IM = (100 * 5) / 5 = 100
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
			assert.equal(body.unrealizedPnl, 100); // 5 * (120 - 100)
			assert.equal(body.usedMargin, 200);
			assert.equal(body.totalEquity, 1050);
			assert.equal(body.availableBalance, 850);
			assert.equal(body.realizedPnl, -50);
		});

		it("returns 404 when authenticated user does not exist", async () => {
			const res = await fetch(`${baseUrl}/api/portfolio`, {
				headers: { Cookie: makeAuthCookie("missing-user") },
			});
			assert.equal(res.status, 404);
			const body = await res.json();
			assert.equal(body.message, "User not found.");
		});

		it("ignores zero-quantity positions and missing mark prices in portfolio summary", async () => {
			mockMarkPrices.set("asset-btc", 51000);
			const positions = new Map();
			positions.set("asset-btc", {
				id: "pos-1",
				userId: "user-partial-mp",
				assetId: "asset-btc",
				side: Side.BID,
				average_price: 50000,
				quantity: 1,
				leverage: 10,
				createdAt: new Date(),
				updatedAt: new Date(),
			});
			positions.set("asset-eth", {
				id: "pos-2",
				userId: "user-partial-mp",
				assetId: "asset-eth",
				side: Side.ASK,
				average_price: 3000,
				quantity: 2, // mark price intentionally missing
				leverage: 5,
				createdAt: new Date(),
				updatedAt: new Date(),
			});
			positions.set("asset-sol", {
				id: "pos-3",
				userId: "user-partial-mp",
				assetId: "asset-sol",
				side: Side.BID,
				average_price: 100,
				quantity: 0, // zero-quantity position
				leverage: 5,
				createdAt: new Date(),
				updatedAt: new Date(),
			});

			mockUsers.set(
				"user-partial-mp",
				createTestUser("user-partial-mp", {
					total_deposit: 5000,
					usdc: 5000,
					initialMargin: 6200,
					positions,
				})
			);

			const res = await fetch(`${baseUrl}/api/portfolio`, {
				headers: { Cookie: makeAuthCookie("user-partial-mp") },
			});
			assert.equal(res.status, 200);
			const body = await res.json();
			assert.equal(body.unrealizedPnl, 1000);
			assert.equal(body.totalEquity, 6000);
			assert.equal(body.availableBalance, -200);

			const posRes = await fetch(`${baseUrl}/api/portfolio/positions`, {
				headers: { Cookie: makeAuthCookie("user-partial-mp") },
			});
			assert.equal(posRes.status, 200);
			const posBody = await posRes.json();
			assert.equal(posBody.length, 2); // zero-quantity SOL skipped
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

		it("returns enriched LONG/SHORT positions, handles unavailable mark prices, and isolates per user", async () => {
			mockMarkPrices.set("asset-btc", 61000);
			// asset-eth intentionally omitted from mockMarkPrices to test graceful null handling

			const userAPositions = new Map();
			userAPositions.set("asset-btc", {
				id: "pos-a1",
				userId: "user-a",
				assetId: "asset-btc",
				side: Side.BID,
				average_price: 60000,
				quantity: 1,
				leverage: 10,
				createdAt: new Date("2026-11-10T10:00:00.000Z"),
				updatedAt: new Date("2026-11-10T10:00:00.000Z"),
			});
			userAPositions.set("asset-eth", {
				id: "pos-a2",
				userId: "user-a",
				assetId: "asset-eth",
				side: Side.ASK,
				average_price: 3000,
				quantity: 2,
				leverage: 5,
				createdAt: new Date("2026-11-10T11:00:00.000Z"),
				updatedAt: new Date("2026-11-10T11:00:00.000Z"),
			});

			const userBPositions = new Map();
			userBPositions.set("asset-sol", {
				id: "pos-b1",
				userId: "user-b",
				assetId: "asset-sol",
				side: Side.BID,
				average_price: 150,
				quantity: 10,
				leverage: 3,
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
			assert.equal(body[0].symbol, "BTC");
			assert.equal(body[0].side, "LONG");
			assert.equal(body[0].quantity, 1);
			assert.equal(body[0].entryPrice, 60000);
			assert.equal(body[0].markPrice, 61000);
			assert.equal(body[0].unrealizedPnl, 1000);

			assert.equal(body[1].symbol, "ETH");
			assert.equal(body[1].side, "SHORT");
			assert.equal(body[1].markPrice, null);
			assert.equal(body[1].unrealizedPnl, null);
		});

		it("filters positions by valid symbol query and rejects invalid symbol", async () => {
			mockMarkPrices.set("asset-btc", 61000);
			const positions = new Map();
			positions.set("asset-btc", {
				id: "pos-1",
				userId: "user-1",
				assetId: "asset-btc",
				side: Side.BID,
				average_price: 60000,
				quantity: 1,
				leverage: 10,
				createdAt: new Date(),
				updatedAt: new Date(),
			});
			positions.set("asset-eth", {
				id: "pos-2",
				userId: "user-1",
				assetId: "asset-eth",
				side: Side.ASK,
				average_price: 3000,
				quantity: 2,
				leverage: 5,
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
			const errBody = await invalidRes.json();
			assert.equal(errBody.message, "symbol is not valid.");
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

		it("returns user-isolated trade history with side, executionPrice, quantity, fees, and timestamp", async () => {
			mockUsers.set("user-a", createTestUser("user-a"));
			mockUsers.set("user-b", createTestUser("user-b"));

			mockTrades = [
				{
					id: "trade-1",
					buyerId: "user-a",
					sellerId: "MARKET_MAKER",
					price: 60500,
					quantity: 0.25,
					assetId: "asset-btc",
					createdAt: new Date("2026-11-20T12:00:00.000Z"),
					asset: { symbol: "BTC" },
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
				fees: null,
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

		it("validates limit, offset, and symbol query parameters and handles DB errors cleanly", async () => {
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

			const badLimitRes = await fetch(`${baseUrl}/api/portfolio/history?limit=0`, {
				headers: { Cookie: makeAuthCookie("user-a") },
			});
			assert.equal(badLimitRes.status, 403);

			const badOffsetRes = await fetch(`${baseUrl}/api/portfolio/history?offset=-2`, {
				headers: { Cookie: makeAuthCookie("user-a") },
			});
			assert.equal(badOffsetRes.status, 403);

			const badEmptySymbolRes = await fetch(`${baseUrl}/api/portfolio/history?symbol=`, {
				headers: { Cookie: makeAuthCookie("user-a") },
			});
			assert.equal(badEmptySymbolRes.status, 403);

			const badLimitTextRes = await fetch(`${baseUrl}/api/portfolio/history?limit=abc`, {
				headers: { Cookie: makeAuthCookie("user-a") },
			});
			assert.equal(badLimitTextRes.status, 403);

			const arraySymbolRes = await fetch(`${baseUrl}/api/portfolio/positions?symbol=BTC&symbol=ETH`, {
				headers: { Cookie: makeAuthCookie("user-a") },
			});
			assert.equal(arraySymbolRes.status, 403);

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

		it("handles self-trades and returns 404 for deleted user on history endpoint", async () => {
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
				},
			];

			const res = await fetch(`${baseUrl}/api/portfolio/history`, {
				headers: { Cookie: makeAuthCookie("user-self") },
			});
			assert.equal(res.status, 200);
			const body = await res.json();
			assert.equal(body.length, 2);
			assert.equal(body[0].id, "trade-self:buy");
			assert.equal(body[0].side, "BUY");
			assert.equal(body[1].id, "trade-self:sell");
			assert.equal(body[1].side, "SELL");

			const missingRes = await fetch(`${baseUrl}/api/portfolio/history`, {
				headers: { Cookie: makeAuthCookie("deleted-user") },
			});
			assert.equal(missingRes.status, 404);
			assert.deepEqual(await missingRes.json(), { message: "User not found." });
		});
	});
});
