import { Asset, Position, Side, User } from "./generated/prisma/client.js";
import {
	OrderWithRequiredPrice,
	PortfolioPosition,
	PortfolioSummary,
	PortfolioTradeHistoryItem,
} from "../../shared/types.mjs";
import { AppError } from "../../shared/error.mjs";
import configData from "../../shared/config.mjs";
import { getUserPortfolioFromDB, getUserTradeHistoryFromDB, userExistsInDB } from "./database.js";
import { getSymbolFromAssetId } from "./store/assetStore.js";
import { getMarkPrice } from "./store/priceStore.js";
import { getUser, isUser } from "./store/userStore.js";
import { UserWithPositionsAndOpenOrders } from "./types.js";
import {
	calculateMaintenanceMargin,
	calculateMarginWithFee,
	calculateMarginWithoutFee,
} from "./utils.js";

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
 * Resolves the authenticated user's live portfolio state from userStore,
 * falling back to PostgreSQL if the store does not yet hold the user.
 */
export async function resolveUserPortfolioState(
	userId: User["id"]
): Promise<Readonly<UserWithPositionsAndOpenOrders>> {
	try {
		if (isUser(userId)) {
			return getUser(userId);
		}
	} catch {
		// In-memory store may be uninitialized in isolated unit tests; fall back to DB.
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

	return {
		id: dbUser.id,
		name: dbUser.name,
		username: dbUser.username,
		img_url: dbUser.img_url,
		total_deposit: dbUser.total_deposit,
		usdc: dbUser.usdc,
		funding_unpaid: dbUser.funding_unpaid,
		maintenanceMargin,
		initialMargin,
		orderMargin,
		positions,
		orders,
	};
}

async function ensureUserExists(userId: User["id"]): Promise<void> {
	try {
		if (isUser(userId)) return;
	} catch {
		// Fall back to DB existence check when store is uninitialized.
	}

	const exists = await userExistsInDB(userId);
	if (!exists) {
		throw new AppError("User not found.", 404);
	}
}

/**
 * Computes portfolio summary metrics (balances, margin, equity, realized and unrealized PnL).
 */
export async function getPortfolioSummary(userId: User["id"]): Promise<PortfolioSummary> {
	const user = await resolveUserPortfolioState(userId);

	let unrealizedPnl = 0;
	for (const position of user.positions.values()) {
		if (position.quantity <= 0) continue;
		const markPrice = tryGetMarkPrice(position.assetId);
		if (markPrice !== null) {
			unrealizedPnl += computePositionUnrealizedPnl(
				position.side,
				position.quantity,
				position.average_price,
				markPrice
			);
		}
	}

	const totalEquity = user.usdc + unrealizedPnl - user.funding_unpaid;
	const usedMargin = user.initialMargin + user.orderMargin;
	const availableBalance = totalEquity - usedMargin;
	const realizedPnl = user.usdc - user.total_deposit;

	return {
		balance: user.usdc,
		availableBalance,
		usedMargin,
		totalEquity,
		realizedPnl,
		unrealizedPnl,
		unpaidFunding: user.funding_unpaid,
	};
}

/**
 * Returns the authenticated user's open positions enriched with symbol, mark price, and unrealized PnL.
 */
export async function getPortfolioPositions(
	userId: User["id"],
	assetId?: Asset["id"]
): Promise<PortfolioPosition[]> {
	const user = await resolveUserPortfolioState(userId);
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
			symbol: tryGetSymbol(position.assetId),
			side: position.side === Side.BID ? "LONG" : "SHORT",
			quantity: position.quantity,
			entryPrice: position.average_price,
			markPrice,
			unrealizedPnl,
			leverage: position.leverage,
			createdAt: position.createdAt,
			updatedAt: position.updatedAt,
		});
	}

	return positions;
}

/**
 * Returns the authenticated user's executed trade history from the Trade table.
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
		const isSelfTrade = trade.buyerId === userId && trade.sellerId === userId;

		if (trade.buyerId === userId) {
			history.push({
				id: isSelfTrade ? `${trade.id}:buy` : trade.id,
				assetId: trade.assetId,
				symbol,
				side: "BUY",
				executionPrice: trade.price,
				quantity: trade.quantity,
				fees: null,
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
				fees: null,
				timestamp: trade.createdAt,
			});
		}
	}

	return history;
}
