import {
	Asset,
	Financial_Record,
	Financial_Record_Type,
	Order,
	Order_Type,
	Portfolio,
	Position,
	Side,
	Trade,
	User,
} from "./generated/prisma/client.js";
import { v4 as uuid } from "uuid";
import {
	OrderWithRequiredPrice,
	PlaceOrder,
	PortfolioPosition,
	PortfolioSummary,
	PortfolioTradeHistoryItem,
} from "../../shared/types.mjs";
import { AppError } from "../../shared/error.mjs";
import {
	FinancialRecordCreateInput,
	PortfolioSyncInput,
	PrismaTx,
	addPositionToDB,
	appendUserBalanceInDB,
	createFinancialRecordInDB,
	ensurePortfolioInDB,
	getClosedPositionsByUserFromDB,
	getFinancialRecordsByUserFromDB,
	getPortfolioRecordFromDB,
	getPositionByIdFromDB,
	getUserPortfolioFromDB,
	getUserTradeHistoryFromDB,
	syncPortfolioInDB,
	updatePositionInDB,
	userExistsInDB,
} from "./database.js";
import {
	calculateAccountEquity,
	calculateAccountMargins,
	calculateAvailableBalance,
	calculatePortfolioSummary,
	calculatePositionInitialMargin,
	calculatePositionMaintenanceMargin,
	calculatePositionPnlDetails,
	calculatePositionRealizedPnl,
	calculateTotalUnrealizedPnl,
	calculateTradingFee,
	tryGetMarkPrice,
} from "./services/portfolioCalculationService.js";
import { getSymbolFromAssetId } from "./store/assetStore.js";
import {
	addPositionToUser,
	adjustInitialMargin,
	adjustMaintainanceMargin,
	adjustUsdc,
	getAllUsers,
	getPositionOfUser,
	getUser,
	isUser,
	removePositionFromUser,
} from "./store/userStore.js";
import { UserWithPositionsAndOpenOrders } from "./types.js";
import { addAccountMetricResponse, addPositionResponse } from "./webSocket/utils.js";

export const QUANTITY_EPSILON = 1e-12;

const processedTradeLegs = new Set<string>();

export function makeTradeLegKey(
	tradeId: Trade["id"],
	userId: User["id"],
	orderOrSide: string
): string {
	return `${tradeId}:${userId}:${orderOrSide}`;
}

export function hasProcessedTradeLeg(key: string): boolean {
	return processedTradeLegs.has(key);
}

export function markTradeLegProcessed(key: string): void {
	processedTradeLegs.add(key);
}

export function snapshotProcessedTradeLegs(): Set<string> {
	return new Set(processedTradeLegs);
}

export function restoreProcessedTradeLegs(snapshot: Set<string>): void {
	processedTradeLegs.clear();
	for (const key of snapshot) {
		processedTradeLegs.add(key);
	}
}

export function clearProcessedTradeLegs(): void {
	processedTradeLegs.clear();
}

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

function mapPositionToPortfolioPosition(position: Position): PortfolioPosition {
	const markPrice = tryGetMarkPrice(position.assetId);
	const metrics = calculatePositionPnlDetails(position, markPrice);

	return {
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
	};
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

		positions.push(mapPositionToPortfolioPosition(position));
	}

	return positions;
}

/**
 * Returns the authenticated user's closed position history (quantity <= 0).
 */
export async function getClosedPortfolioPositions(
	userId: User["id"],
	options?: { assetId?: Asset["id"]; limit?: number; offset?: number }
): Promise<PortfolioPosition[]> {
	await ensureUserExists(userId);
	const closedPositions = await getClosedPositionsByUserFromDB(userId, options);
	return closedPositions.map(mapPositionToPortfolioPosition);
}

async function findPositionAcrossStores(
	userId: User["id"],
	positionId: Position["id"]
): Promise<Position | null> {
	const liveUser = tryGetLiveUser(userId);
	if (liveUser) {
		for (const pos of liveUser.positions.values()) {
			if (pos.id === positionId) {
				return pos;
			}
		}
	}

	try {
		const allUsers = getAllUsers();
		if (allUsers) {
			for (const u of allUsers.values()) {
				for (const pos of u.positions.values()) {
					if (pos.id === positionId) {
						return pos;
					}
				}
			}
		}
	} catch {
		// userStore may not be initialized in isolated route tests
	}

	return await getPositionByIdFromDB(positionId);
}

/**
 * Returns a single position by ID, enforcing ownership by the authenticated user.
 */
export async function getPortfolioPositionById(
	userId: User["id"],
	positionId: Position["id"]
): Promise<PortfolioPosition> {
	const position = await findPositionAcrossStores(userId, positionId);
	if (!position) {
		throw new AppError("Position not found.", 404);
	}
	if (position.userId !== userId) {
		throw new AppError("Forbidden: You do not have access to this position.", 403);
	}
	return mapPositionToPortfolioPosition(position);
}

/**
 * Validates ownership and parameters for closing an open position (partially or fully)
 * and builds the corresponding opposite-side order for the matching engine.
 */
export async function validateAndBuildClosePositionOrder(
	userId: User["id"],
	positionId: Position["id"],
	options?: { quantity?: number; type?: Order_Type; price?: number }
): Promise<{ position: Position; closeOrder: PlaceOrder }> {
	const position = await findPositionAcrossStores(userId, positionId);
	if (!position) {
		throw new AppError("Position not found.", 404);
	}
	if (position.userId !== userId) {
		throw new AppError("Forbidden: You cannot close another user's position.", 403);
	}
	if (position.quantity <= 0) {
		throw new AppError("Position is already closed.", 400);
	}

	const rawQuantity = options?.quantity ?? position.quantity;
	if (!Number.isFinite(rawQuantity) || rawQuantity <= 0) {
		throw new AppError("Close quantity must be greater than zero.", 400);
	}
	if (rawQuantity > position.quantity + QUANTITY_EPSILON) {
		throw new AppError("Close quantity cannot exceed open position quantity.", 400);
	}

	const quantity =
		Math.abs(rawQuantity - position.quantity) <= QUANTITY_EPSILON
			? position.quantity
			: rawQuantity;
	const orderType = options?.type ?? Order_Type.MARKET;
	if (orderType === Order_Type.LIMIT && (options?.price === undefined || !Number.isFinite(options.price) || options.price <= 0)) {
		throw new AppError("Price is required for a limit close order.", 400);
	}

	return {
		position,
		closeOrder: {
			type: orderType,
			side: position.side === Side.BID ? Side.ASK : Side.BID,
			assetId: position.assetId,
			quantity,
			leverage: position.leverage,
			...(options?.price !== undefined ? { price: options.price } : {}),
		},
	};
}

export type UserPortfolioDelta = {
	user: UserWithPositionsAndOpenOrders;
	initialBalance: number;
	initialTotalDeposited: number;
	realizedPnlDelta: number;
	depositedDelta: number;
	withdrawnDelta: number;
	feesPaidDelta: number;
	fundingPaidDelta: number;
};

export type TradeLegApplication = {
	duplicate: boolean;
	fee: number;
	grossRealizedPnl: number;
	netRealizedPnl: number;
	closedPosition: Position | null;
	activePosition: Position | null;
	positionActions: Array<(tx: PrismaTx) => Promise<any>>;
	financialRecords: FinancialRecordCreateInput[];
	balanceDelta: number;
	realizedPnlDelta: number;
	feesPaidDelta: number;
};

/**
 * Applies a single executed trade leg (maker or taker) to a user's position,
 * margins, cash balance, and portfolio/financial-record staging.
 * Idempotent per (tradeId, userId, orderId/side).
 */
export function applyTradeLegToUserPortfolio(params: {
	trade: Trade;
	user: UserWithPositionsAndOpenOrders;
	side: Side;
	leverage: number;
	isMaker: boolean;
	orderId?: Order["id"] | null;
}): TradeLegApplication {
	const { trade, user, side, leverage, isMaker, orderId = null } = params;
	const legKey = makeTradeLegKey(trade.id, user.id, orderId ?? side);

	if (hasProcessedTradeLeg(legKey)) {
		return {
			duplicate: true,
			fee: 0,
			grossRealizedPnl: 0,
			netRealizedPnl: 0,
			closedPosition: null,
			activePosition: getPositionOfUser(user, trade.assetId) ?? null,
			positionActions: [],
			financialRecords: [],
			balanceDelta: 0,
			realizedPnlDelta: 0,
			feesPaidDelta: 0,
		};
	}

	const initialBalance = user.usdc;
	const initialTotalDeposited = user.total_deposit;
	const fee = calculateTradingFee(trade.price, trade.quantity, leverage, isMaker);
	const position = getPositionOfUser(user, trade.assetId);
	const now = new Date(Date.now());
	const positionActions: Array<(tx: PrismaTx) => Promise<any>> = [];
	const financialRecords: FinancialRecordCreateInput[] = [];

	let grossRealizedPnl = 0;
	let closedPosition: Position | null = null;
	let activePosition: Position | null = null;
	let realizedPnlPositionId: string | null = null;
	let feePositionId: string | null = null;

	if (!position) {
		adjustMaintainanceMargin(user, calculatePositionMaintenanceMargin(trade.price, trade.quantity));
		adjustInitialMargin(user, calculatePositionInitialMargin(trade.price, trade.quantity, leverage));

		const newPosition: Position = {
			id: uuid(),
			side,
			assetId: trade.assetId,
			userId: user.id,
			portfolioId: user.portfolioId ?? null,
			average_price: trade.price,
			quantity: trade.quantity,
			leverage,
			realized_pnl: 0,
			createdAt: now,
			updatedAt: now,
		};
		addPositionToUser(user, newPosition);
		const posSnapshot = { ...newPosition };
		positionActions.push(async (tx) => {
			const pfId = user.portfolioId ?? (await ensurePortfolioInDB(user, tx)).id;
			user.portfolioId = pfId;
			newPosition.portfolioId = pfId;
			posSnapshot.portfolioId = pfId;
			return addPositionToDB(posSnapshot, tx);
		});
		addPositionResponse({ ...newPosition });
		activePosition = newPosition;
		feePositionId = newPosition.id;
	} else if (position.side === side) {
		adjustMaintainanceMargin(user, calculatePositionMaintenanceMargin(trade.price, trade.quantity));
		adjustInitialMargin(user, calculatePositionInitialMargin(trade.price, trade.quantity, leverage));

		const newQuantity = position.quantity + trade.quantity;
		const newAveragePrice =
			(position.average_price * position.quantity + trade.price * trade.quantity) / newQuantity;

		position.quantity = newQuantity;
		position.average_price = newAveragePrice;
		position.updatedAt = now;

		const posSnapshot = { ...position };
		positionActions.push(async (tx) => {
			const pfId = posSnapshot.portfolioId ?? user.portfolioId ?? (await ensurePortfolioInDB(user, tx)).id;
			user.portfolioId = pfId;
			position.portfolioId = pfId;
			posSnapshot.portfolioId = pfId;
			return updatePositionInDB(posSnapshot, tx);
		});
		addPositionResponse({ ...position });
		activePosition = position;
		feePositionId = position.id;
	} else if (position.quantity > trade.quantity + QUANTITY_EPSILON) {
		adjustMaintainanceMargin(
			user,
			-calculatePositionMaintenanceMargin(position.average_price, trade.quantity)
		);
		adjustInitialMargin(
			user,
			-calculatePositionInitialMargin(position.average_price, trade.quantity, position.leverage)
		);

		grossRealizedPnl = calculatePositionRealizedPnl(
			position.side,
			trade.quantity,
			position.average_price,
			trade.price
		).grossPnl;

		position.quantity -= trade.quantity;
		position.realized_pnl += grossRealizedPnl;
		position.updatedAt = now;

		const posSnapshot = { ...position };
		positionActions.push(async (tx) => {
			const pfId = posSnapshot.portfolioId ?? user.portfolioId ?? (await ensurePortfolioInDB(user, tx)).id;
			user.portfolioId = pfId;
			position.portfolioId = pfId;
			posSnapshot.portfolioId = pfId;
			return updatePositionInDB(posSnapshot, tx);
		});
		addPositionResponse({ ...position });
		activePosition = position;
		realizedPnlPositionId = position.id;
		feePositionId = position.id;
	} else if (Math.abs(position.quantity - trade.quantity) <= QUANTITY_EPSILON) {
		const closedQty = position.quantity;
		adjustMaintainanceMargin(
			user,
			-calculatePositionMaintenanceMargin(position.average_price, closedQty)
		);
		adjustInitialMargin(
			user,
			-calculatePositionInitialMargin(position.average_price, closedQty, position.leverage)
		);

		grossRealizedPnl = calculatePositionRealizedPnl(
			position.side,
			closedQty,
			position.average_price,
			trade.price
		).grossPnl;

		position.quantity = 0;
		position.realized_pnl += grossRealizedPnl;
		position.updatedAt = now;

		removePositionFromUser(user, trade.assetId);
		if (user.positions.size === 0) {
			user.initialMargin = 0;
			user.maintenanceMargin = 0;
		}

		// Preserve closed position record instead of deleting it permanently
		const posSnapshot = { ...position };
		positionActions.push(async (tx) => {
			const pfId = posSnapshot.portfolioId ?? user.portfolioId ?? (await ensurePortfolioInDB(user, tx)).id;
			user.portfolioId = pfId;
			position.portfolioId = pfId;
			posSnapshot.portfolioId = pfId;
			return updatePositionInDB(posSnapshot, tx);
		});
		addPositionResponse({ ...position });
		closedPosition = position;
		realizedPnlPositionId = position.id;
		feePositionId = position.id;
	} else {
		const closedQty = position.quantity;
		const oppositeQty = trade.quantity - closedQty;

		adjustMaintainanceMargin(
			user,
			-calculatePositionMaintenanceMargin(position.average_price, closedQty)
		);
		adjustInitialMargin(
			user,
			-calculatePositionInitialMargin(position.average_price, closedQty, position.leverage)
		);

		grossRealizedPnl = calculatePositionRealizedPnl(
			position.side,
			closedQty,
			position.average_price,
			trade.price
		).grossPnl;

		// Preserve the closed leg as closed history
		position.quantity = 0;
		position.realized_pnl += grossRealizedPnl;
		position.updatedAt = now;

		const closedSnapshot = { ...position };
		positionActions.push(async (tx) => {
			const pfId = closedSnapshot.portfolioId ?? user.portfolioId ?? (await ensurePortfolioInDB(user, tx)).id;
			user.portfolioId = pfId;
			position.portfolioId = pfId;
			closedSnapshot.portfolioId = pfId;
			return updatePositionInDB(closedSnapshot, tx);
		});
		addPositionResponse({ ...position });
		closedPosition = position;
		realizedPnlPositionId = position.id;

		// Open the new opposite-direction position
		adjustMaintainanceMargin(user, calculatePositionMaintenanceMargin(trade.price, oppositeQty));
		adjustInitialMargin(user, calculatePositionInitialMargin(trade.price, oppositeQty, leverage));

		const newPosition: Position = {
			id: uuid(),
			side,
			assetId: trade.assetId,
			userId: user.id,
			portfolioId: user.portfolioId ?? null,
			average_price: trade.price,
			quantity: oppositeQty,
			leverage,
			realized_pnl: 0,
			createdAt: now,
			updatedAt: now,
		};
		addPositionToUser(user, newPosition);
		const newPosSnapshot = { ...newPosition };
		positionActions.push(async (tx) => {
			const pfId = user.portfolioId ?? (await ensurePortfolioInDB(user, tx)).id;
			user.portfolioId = pfId;
			newPosition.portfolioId = pfId;
			newPosSnapshot.portfolioId = pfId;
			return addPositionToDB(newPosSnapshot, tx);
		});
		addPositionResponse({ ...newPosition });
		activePosition = newPosition;
		feePositionId = newPosition.id;
	}

	// Update cash balance sequentially and build financial ledger entries
	if (realizedPnlPositionId !== null) {
		adjustUsdc(user, -grossRealizedPnl);
		financialRecords.push({
			userId: user.id,
			portfolioId: user.portfolioId ?? null,
			assetId: trade.assetId,
			orderId,
			tradeId: trade.id,
			positionId: realizedPnlPositionId,
			type: Financial_Record_Type.REALIZED_PNL,
			amount: grossRealizedPnl,
			balance_after: user.usdc,
			description: `Realized PnL on ${tryGetSymbol(trade.assetId)} trade`,
			initialAccountBalance: initialBalance,
			initialTotalDeposited,
		});
	}

	if (fee > 0) {
		adjustUsdc(user, fee);
	}
	financialRecords.push({
		userId: user.id,
		portfolioId: user.portfolioId ?? null,
		assetId: trade.assetId,
		orderId,
		tradeId: trade.id,
		positionId: feePositionId,
		type: Financial_Record_Type.TRADING_FEE,
		amount: fee > 0 ? -fee : 0,
		balance_after: user.usdc,
		description: `${isMaker ? "Maker" : "Taker"} fee on ${tryGetSymbol(trade.assetId)} trade`,
		initialAccountBalance: initialBalance,
		initialTotalDeposited,
	});

	const balanceDelta = grossRealizedPnl - fee;
	markTradeLegProcessed(legKey);
	addAccountMetricResponse(user);

	return {
		duplicate: false,
		fee,
		grossRealizedPnl,
		netRealizedPnl: balanceDelta,
		closedPosition,
		activePosition,
		positionActions,
		financialRecords,
		balanceDelta,
		realizedPnlDelta: balanceDelta,
		feesPaidDelta: fee,
	};
}

/**
 * Builds the transactional Portfolio sync action from a user's current live state
 * and accumulated operation deltas.
 */
export function buildPortfolioSyncAction(delta: UserPortfolioDelta): (tx: PrismaTx) => Promise<Portfolio> {
	const { user } = delta;
	const { unrealizedPnl } = calculateTotalUnrealizedPnl(user.positions.values());
	const totalEquity = calculateAccountEquity(user.usdc, unrealizedPnl, user.funding_unpaid);
	const lockedMargin = user.initialMargin + user.orderMargin;
	const availableBalance = calculateAvailableBalance(totalEquity, lockedMargin);

	const syncInput: PortfolioSyncInput = {
		userId: user.id,
		portfolioId: user.portfolioId ?? null,
		accountBalance: user.usdc,
		availableBalance,
		lockedMargin,
		maintenanceMargin: user.maintenanceMargin,
		unrealizedPnl,
		realizedPnlDelta: delta.realizedPnlDelta,
		depositedDelta: delta.depositedDelta,
		withdrawnDelta: delta.withdrawnDelta,
		feesPaidDelta: delta.feesPaidDelta,
		fundingPaidDelta: delta.fundingPaidDelta,
		initialTotalDeposited: delta.initialTotalDeposited,
	};

	return async (tx: PrismaTx) => {
		const portfolio = await syncPortfolioInDB(syncInput, tx);
		user.portfolioId = portfolio.id;
		return portfolio;
	};
}

/**
 * Creates a Financial_Record transactionally using the resolved user portfolio.
 */
export function buildFinancialRecordAction(
	record: FinancialRecordCreateInput,
	user?: UserWithPositionsAndOpenOrders
): (tx: PrismaTx) => Promise<any> {
	return async (tx: PrismaTx) => {
		const payload: FinancialRecordCreateInput = {
			...record,
			portfolioId: record.portfolioId ?? user?.portfolioId ?? null,
		};
		return createFinancialRecordInDB(payload, tx);
	};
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
		const records = (trade.financial_records ?? []) as Array<{
			type?: Financial_Record_Type;
			amount: number;
		}>;
		const feeRecords = records.filter(
			(record) => !record.type || record.type === Financial_Record_Type.TRADING_FEE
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
