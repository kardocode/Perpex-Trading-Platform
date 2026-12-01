import {
	Asset,
	Financial_Record,
	Financial_Record_Type,
	Portfolio,
	Position,
	Side,
	User,
} from "./generated/prisma/client.js";
import {
	ClosedPositionItem,
	OrderWithRequiredPrice,
	PortfolioPosition,
	PortfolioSummary,
	PortfolioTradeHistoryItem,
} from "../../shared/types.mjs";
import { AppError } from "../../shared/error.mjs";
import {
	getClosedPositionsFromDB,
	getFinancialRecordsByUserFromDB,
	getPortfolioRecordFromDB,
	getUserPortfolioFromDB,
	getUserTradeHistoryFromDB,
	userExistsInDB,
} from "./database.js";
import {
	calculateAccountMargins,
	calculatePortfolioSummary,
	calculatePositionPnlDetails,
	tryGetMarkPrice,
} from "./services/portfolioCalculationService.js";
import { getSymbolFromAssetId } from "./store/assetStore.js";
import { getUser, isUser } from "./store/userStore.js";
import { UserWithPositionsAndOpenOrders } from "./types.js";

type PortfolioContext = {
	user: Readonly<UserWithPositionsAndOpenOrders>;
	dbPortfolio: Portfolio | null;
	financialRecords: ReadonlyArray<Pick<Financial_Record, "type" | "amount">>;
	fromLiveStore: boolean;
};

function tryGetSymbol(assetId: Asset["id"]): Asset["symbol"] {
	try {
		return getSymbolFromAssetId(assetId);
	} catch {
		return assetId;
	}
}

function tryGetLiveUser(userId: User["id"]): Readonly<UserWithPositionsAndOpenOrders> | null {
	try {
		return isUser(userId) ? getUser(userId) : null;
	} catch {
		return null;
	}
}

/**
 * Resolves the user's live in-memory state (if cached) together with their
 * persisted Portfolio & Financial_Record records from PR #8's schema,
 * falling back to PostgreSQL if the in-memory store does not hold the user.
 */
async function resolvePortfolioContext(userId: User["id"]): Promise<PortfolioContext> {
	const liveUser = tryGetLiveUser(userId);
	if (liveUser) {
		const [dbPortfolio, financialRecords] = await Promise.all([
			getPortfolioRecordFromDB(userId),
			getFinancialRecordsByUserFromDB(userId),
		]);
		return {
			user: liveUser,
			dbPortfolio,
			financialRecords,
			fromLiveStore: true,
		};
	}

	const dbUser = await getUserPortfolioFromDB(userId);
	if (!dbUser) {
		throw new AppError("User not found.", 404);
	}

	const positions = new Map<Asset["id"], Position>();
	for (const position of dbUser.positions) {
		if (position.quantity <= 0) continue;
		positions.set(position.assetId, position);
	}

	const orders = new Map<OrderWithRequiredPrice["id"], OrderWithRequiredPrice>();
	for (const order of dbUser.orders) {
		if (order.price === null) continue;
		if (order.quantity - order.filled_quantity <= 0) continue;
		orders.set(order.id, { ...order, price: order.price });
	}

	const dbPortfolio = dbUser.portfolio;
	const margins = calculateAccountMargins(positions.values(), orders.values());
	const balance = dbPortfolio?.account_balance ?? dbUser.usdc;

	return {
		user: {
			id: dbUser.id,
			name: dbUser.name,
			username: dbUser.username,
			img_url: dbUser.img_url,
			total_deposit: dbUser.total_deposit,
			usdc: balance,
			funding_unpaid: dbUser.funding_unpaid,
			maintenanceMargin:
				margins.maintenanceMargin > 0
					? margins.maintenanceMargin
					: (dbPortfolio?.maintenance_margin ?? 0),
			initialMargin: margins.initialMargin,
			orderMargin: margins.orderMargin,
			positions,
			orders,
		},
		dbPortfolio,
		financialRecords: dbUser.financial_records ?? [],
		fromLiveStore: false,
	};
}

async function ensureUserExists(userId: User["id"]): Promise<void> {
	if (tryGetLiveUser(userId)) return;

	const exists = await userExistsInDB(userId);
	if (!exists) {
		throw new AppError("User not found.", 404);
	}
}

/**
 * Computes portfolio summary metrics using the central portfolio calculation service.
 */
export async function getPortfolioSummary(userId: User["id"]): Promise<PortfolioSummary> {
	const { user, dbPortfolio, financialRecords, fromLiveStore } =
		await resolvePortfolioContext(userId);

	return calculatePortfolioSummary({
		balance: user.usdc,
		totalDeposit: user.total_deposit,
		unpaidFunding: user.funding_unpaid,
		positions: user.positions.values(),
		openOrders: user.orders.values(),
		cachedMargins: {
			initialMargin: user.initialMargin,
			maintenanceMargin: user.maintenanceMargin,
			orderMargin: user.orderMargin,
		},
		dbPortfolio,
		financialRecords,
		fromLiveStore,
	});
}

/**
 * Returns the authenticated user's open positions enriched with symbol, mark price,
 * unrealized PnL, ROE percentage, initial margin, and position-level realized PnL.
 */
export async function getPortfolioPositions(
	userId: User["id"],
	assetId?: Asset["id"]
): Promise<PortfolioPosition[]> {
	const { user } = await resolvePortfolioContext(userId);
	const positions: PortfolioPosition[] = [];

	for (const position of user.positions.values()) {
		if (position.quantity <= 0) continue;
		if (assetId && position.assetId !== assetId) continue;

		const markPrice = tryGetMarkPrice(position.assetId);
		const metrics = calculatePositionPnlDetails(position, markPrice);

		positions.push({
			id: position.id,
			assetId: position.assetId,
			portfolioId: position.portfolioId,
			symbol: tryGetSymbol(position.assetId),
			side: position.side === "BID" ? "LONG" : "SHORT",
			quantity: position.quantity,
			entryPrice: position.average_price,
			markPrice: metrics.markPrice,
			unrealizedPnl: metrics.unrealizedPnl,
			pnlPercentage: metrics.pnlPercentage,
			realizedPnl: metrics.realizedPnl,
			initialMargin: metrics.initialMargin,
			leverage: position.leverage,
			createdAt: position.createdAt,
			updatedAt: position.updatedAt,
		});
	}

	return positions;
}

/**
 * Returns the authenticated user's executed trade history from Trade,
 * resolving associated trading fees and realized PnL from Financial_Record when present.
 */
export async function getPortfolioTradeHistory(
	userId: User["id"],
	options?: { assetId?: Asset["id"]; limit?: number; offset?: number }
): Promise<PortfolioTradeHistoryItem[]> {
	await ensureUserExists(userId);

	const trades = await getUserTradeHistoryFromDB(userId, options);
	const history: PortfolioTradeHistoryItem[] = [];

	for (const trade of trades) {
		const symbol = trade.asset?.symbol ?? tryGetSymbol(trade.assetId);
		const records = trade.financial_records ?? [];
		const feeRecords = records.filter(
			(record) => record.type === Financial_Record_Type.TRADING_FEE
		);
		const pnlRecords = records.filter(
			(record) => record.type === Financial_Record_Type.REALIZED_PNL
		);
		const fees =
			feeRecords.length > 0
				? feeRecords.reduce((total, record) => total + Math.abs(record.amount), 0)
				: null;
		const realizedPnl =
			pnlRecords.length > 0
				? pnlRecords.reduce((total, record) => total + record.amount, 0)
				: null;

		const isSelfTrade = trade.buyerId === userId && trade.sellerId === userId;

		if (trade.buyerId === userId) {
			history.push({
				id: isSelfTrade ? `${trade.id}:buy` : trade.id,
				assetId: trade.assetId,
				symbol,
				side: "BUY",
				executionPrice: trade.price,
				quantity: trade.quantity,
				fees,
				realizedPnl,
				timestamp: trade.createdAt,
			});
		}

		if (trade.sellerId === userId) {
			history.push({
				id: isSelfTrade ? `${trade.id}:sell` : trade.id,
				assetId: trade.assetId,
				symbol,
				side: "SELL",
				executionPrice: trade.price,
				quantity: trade.quantity,
				fees,
				realizedPnl,
				timestamp: trade.createdAt,
			});
		}
	}

	return history;
}

/**
 * Returns preserved closed position history for the authenticated user.
 */
export async function getPortfolioClosedPositions(
	userId: User["id"],
	options?: { assetId?: Asset["id"]; limit?: number; offset?: number }
): Promise<ClosedPositionItem[]> {
	await ensureUserExists(userId);

	const closed = await getClosedPositionsFromDB(userId, options);
	return closed.map((entry) => ({
		id: entry.id,
		assetId: entry.assetId,
		portfolioId: entry.portfolioId,
		symbol: entry.asset?.symbol ?? tryGetSymbol(entry.assetId),
		side: entry.side === Side.BID ? "LONG" : "SHORT",
		entryPrice: entry.entry_price,
		exitPrice: entry.exit_price,
		quantity: entry.quantity,
		leverage: entry.leverage,
		realizedPnl: entry.realized_pnl,
		fees: entry.fees,
		closeType: entry.close_type,
		closedAt: entry.closedAt,
	}));
}
