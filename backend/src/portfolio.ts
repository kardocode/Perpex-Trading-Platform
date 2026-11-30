import { Asset, Portfolio, Position, Side, User } from "./generated/prisma/client.js";
import {
	OrderWithRequiredPrice,
	PortfolioPosition,
	PortfolioSummary,
	PortfolioTradeHistoryItem,
} from "../../shared/types.mjs";
import { AppError } from "../../shared/error.mjs";
import configData from "../../shared/config.mjs";
import {
	getPortfolioRecordFromDB,
	getUserPortfolioFromDB,
	getUserTradeHistoryFromDB,
	userExistsInDB,
} from "./database.js";
import { getSymbolFromAssetId } from "./store/assetStore.js";
import { getMarkPrice } from "./store/priceStore.js";
import { getUser, isUser } from "./store/userStore.js";
import { UserWithPositionsAndOpenOrders } from "./types.js";
import {
	calculateMaintenanceMargin,
	calculateMarginWithFee,
	calculateMarginWithoutFee,
} from "./utils.js";

type PortfolioContext = {
	user: Readonly<UserWithPositionsAndOpenOrders>;
	dbPortfolio: Portfolio | null;
	fromLiveStore: boolean;
};

function tryGetMarkPrice(assetId: Asset["id"]): number | null {
	try {
		return getMarkPrice(assetId);
	} catch {
		return null;
	}
}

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
 * Computes unrealized PnL for a single open position given a mark price.
 */
export function computePositionUnrealizedPnl(
	side: Side,
	quantity: number,
	entryPrice: number,
	markPrice: number
): number {
	const priceDelta = markPrice - entryPrice;
	return side === Side.BID ? quantity * priceDelta : quantity * -priceDelta;
}

/**
 * Resolves the user's live in-memory state (if cached) together with their
 * persisted Portfolio record from PR #8's schema, falling back to PostgreSQL
 * if the in-memory store does not hold the user.
 */
async function resolvePortfolioContext(userId: User["id"]): Promise<PortfolioContext> {
	const liveUser = tryGetLiveUser(userId);
	if (liveUser) {
		const dbPortfolio = await getPortfolioRecordFromDB(userId);
		return {
			user: liveUser,
			dbPortfolio,
			fromLiveStore: true,
		};
	}

	const dbUser = await getUserPortfolioFromDB(userId);
	if (!dbUser) {
		throw new AppError("User not found.", 404);
	}

	const positions = new Map<Asset["id"], Position>();
	let initialMargin = 0;
	let maintenanceMargin = 0;

	for (const position of dbUser.positions) {
		if (position.quantity <= 0) continue;
		initialMargin += calculateMarginWithoutFee(
			position.average_price,
			position.quantity,
			position.leverage
		);
		maintenanceMargin += calculateMaintenanceMargin(position.average_price, position.quantity);
		positions.set(position.assetId, position);
	}

	const orders = new Map<OrderWithRequiredPrice["id"], OrderWithRequiredPrice>();
	let orderMargin = 0;

	for (const order of dbUser.orders) {
		if (order.price === null) continue;
		const remainingQuantity = order.quantity - order.filled_quantity;
		if (remainingQuantity <= 0) continue;
		const orderWithPrice: OrderWithRequiredPrice = { ...order, price: order.price };
		orderMargin += calculateMarginWithFee(
			remainingQuantity,
			orderWithPrice.price,
			orderWithPrice.leverage,
			configData.maker_fee
		);
		orders.set(order.id, orderWithPrice);
	}

	const dbPortfolio = dbUser.portfolio;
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
				maintenanceMargin > 0 ? maintenanceMargin : (dbPortfolio?.maintenance_margin ?? 0),
			initialMargin,
			orderMargin,
			positions,
			orders,
		},
		dbPortfolio,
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
 * Computes portfolio summary metrics combining live position/margin state
 * with persisted Portfolio fields from PR #8.
 */
export async function getPortfolioSummary(userId: User["id"]): Promise<PortfolioSummary> {
	const { user, dbPortfolio, fromLiveStore } = await resolvePortfolioContext(userId);

	let unrealizedPnl = 0;
	let hasAnyMarkPrice = false;
	for (const position of user.positions.values()) {
		if (position.quantity <= 0) continue;
		const markPrice = tryGetMarkPrice(position.assetId);
		if (markPrice !== null) {
			hasAnyMarkPrice = true;
			unrealizedPnl += computePositionUnrealizedPnl(
				position.side,
				position.quantity,
				position.average_price,
				markPrice
			);
		}
	}

	if (!hasAnyMarkPrice && dbPortfolio && (user.positions.size > 0 || dbPortfolio.unrealized_pnl !== 0)) {
		unrealizedPnl = dbPortfolio.unrealized_pnl;
	}

	const balance = user.usdc;
	const computedUsedMargin = user.initialMargin + user.orderMargin;
	const usedMargin =
		fromLiveStore || computedUsedMargin > 0
			? computedUsedMargin
			: (dbPortfolio?.locked_margin ?? 0);

	const totalEquity = balance + unrealizedPnl - user.funding_unpaid;
	const availableBalance = totalEquity - usedMargin;

	let realizedPnl: number;
	if (dbPortfolio && dbPortfolio.realized_pnl !== 0) {
		realizedPnl = dbPortfolio.realized_pnl;
	} else if (fromLiveStore) {
		realizedPnl = user.usdc - user.total_deposit;
	} else if (dbPortfolio) {
		realizedPnl =
			dbPortfolio.account_balance - (dbPortfolio.total_deposited - dbPortfolio.total_withdrawn);
	} else {
		realizedPnl = user.usdc - user.total_deposit;
	}

	return {
		balance,
		availableBalance,
		usedMargin,
		totalEquity,
		realizedPnl,
		unrealizedPnl,
		unpaidFunding: user.funding_unpaid,
		maintenanceMargin: user.maintenanceMargin,
		totalDeposited: dbPortfolio?.total_deposited ?? user.total_deposit,
		totalWithdrawn: dbPortfolio?.total_withdrawn ?? 0,
		totalFeesPaid: dbPortfolio?.total_fees_paid ?? 0,
		totalFundingPaid: dbPortfolio?.total_funding_paid ?? 0,
	};
}

/**
 * Returns the authenticated user's open positions enriched with symbol, mark price,
 * unrealized PnL, and position-level realized PnL.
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
		const unrealizedPnl =
			markPrice !== null
				? computePositionUnrealizedPnl(
						position.side,
						position.quantity,
						position.average_price,
						markPrice
					)
				: null;

		positions.push({
			id: position.id,
			assetId: position.assetId,
			portfolioId: position.portfolioId,
			symbol: tryGetSymbol(position.assetId),
			side: position.side === Side.BID ? "LONG" : "SHORT",
			quantity: position.quantity,
			entryPrice: position.average_price,
			markPrice,
			unrealizedPnl,
			realizedPnl: position.realized_pnl,
			leverage: position.leverage,
			createdAt: position.createdAt,
			updatedAt: position.updatedAt,
		});
	}

	return positions;
}

/**
 * Returns the authenticated user's executed trade history from Trade,
 * resolving associated trading fees from Financial_Record when present.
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
		const feeRecords = trade.financial_records ?? [];
		const fees =
			feeRecords.length > 0
				? feeRecords.reduce((total, record) => total + Math.abs(record.amount), 0)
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
				timestamp: trade.createdAt,
			});
		}
	}

	return history;
}
