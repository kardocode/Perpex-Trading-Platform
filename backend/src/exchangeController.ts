import {
	Financial_Record_Type,
	Order,
	Order_Status,
	Order_Type,
	Position,
	PrismaPromise,
	Side,
	Trade,
	User,
} from "./generated/prisma/client.js";
import {
	PrismaTx,
	appendUserBalanceInDB,
	depositInDB,
	ensurePortfolioInDB,
	findExistingTradeFinancialRecordInDB,
	liquidateUserInDB,
	pushToDatabase,
} from "./database.js";
import { cancelOrder, matchingEngine } from "./matchingEngine.js";
import { addAccountMetricResponse, respondToSubscribers } from "./webSocket/utils.js";
import { clearAllResponses } from "./webSocket/state.js";
import { UserWithPositionsAndOpenOrders } from "./types.js";
import { v4 as uuid } from "uuid";
import { AppError } from "../../shared/error.mjs";
import { PlaceOrder } from "../../shared/types.mjs";
import { deposit, getAllUsers, getUser, isUser, restoreUsersState, snapshotUsersState } from "./store/userStore.js";
import { restoreOrderbooks, snapshotOrderbooks } from "./store/orderbookStore.js";
import { restoreCandles, snapshotCandles } from "./store/candleStore.js";
import {
	calculateAccountEquity,
	calculateAvailableBalance,
	calculateTotalUnrealizedPnl,
} from "./services/portfolioCalculationService.js";
import {
	QUANTITY_EPSILON,
	UserPortfolioDelta,
	applyTradeLegToUserPortfolio,
	buildFinancialRecordAction,
	buildPortfolioSyncAction,
	hasProcessedTradeLeg,
	makeTradeLegKey,
	markTradeLegProcessed,
	restoreProcessedTradeLegs,
	snapshotProcessedTradeLegs,
	validateAndBuildClosePositionOrder,
} from "./portfolio.js";

export type ExchangeDatabaseAction = (tx: PrismaTx) => Promise<any> | PrismaPromise<any>;

// Kept exported for existing callers (e.g. fundingJob) that push raw actions directly.
export let databaseActions: Array<ExchangeDatabaseAction> = [];

type ExchangeStagingContext = {
	portfolioDeltas: Map<User["id"], UserPortfolioDelta>;
	orderActions: Array<ExchangeDatabaseAction>;
	tradeActions: Array<ExchangeDatabaseAction>;
	positionActions: Array<ExchangeDatabaseAction>;
	financialRecordActions: Array<ExchangeDatabaseAction>;
	userActions: Array<ExchangeDatabaseAction>;
	candleActions: Array<ExchangeDatabaseAction>;
};

let activeStaging: ExchangeStagingContext | null = null;
let operationQueue: Promise<void> = Promise.resolve();

const IDEMPOTENCY_TTL_MS = 5 * 60 * 1000;
const closePositionIdempotencyCache = new Map<
	string,
	{ timestamp: number; order: Order | PlaceOrder }
>();

function pruneIdempotencyCache(now: number): void {
	for (const [key, entry] of closePositionIdempotencyCache) {
		if (now - entry.timestamp > IDEMPOTENCY_TTL_MS) {
			closePositionIdempotencyCache.delete(key);
		}
	}
}

function createEmptyStaging(): ExchangeStagingContext {
	return {
		portfolioDeltas: new Map(),
		orderActions: [],
		tradeActions: [],
		positionActions: [],
		financialRecordActions: [],
		userActions: [],
		candleActions: [],
	};
}

export function touchUserPortfolioDelta(
	user: UserWithPositionsAndOpenOrders,
	initialBalanceOverride?: number,
	initialTotalDepositedOverride?: number
): UserPortfolioDelta {
	const ctx = activeStaging;
	if (!ctx) {
		throw new Error("touchUserPortfolioDelta called outside runExchangeOperation.");
	}
	let entry = ctx.portfolioDeltas.get(user.id);
	if (!entry) {
		entry = {
			user,
			initialBalance: initialBalanceOverride ?? user.usdc,
			initialTotalDeposited: initialTotalDepositedOverride ?? user.total_deposit,
			realizedPnlDelta: 0,
			depositedDelta: 0,
			withdrawnDelta: 0,
			feesPaidDelta: 0,
			fundingPaidDelta: 0,
		};
		ctx.portfolioDeltas.set(user.id, entry);
	}
	return entry;
}

export function recordPortfolioDelta(
	user: UserWithPositionsAndOpenOrders,
	deltas: {
		realizedPnlDelta?: number;
		depositedDelta?: number;
		withdrawnDelta?: number;
		feesPaidDelta?: number;
		fundingPaidDelta?: number;
	},
	initialOverrides?: { initialBalance?: number; initialTotalDeposited?: number }
) {
	const entry = touchUserPortfolioDelta(
		user,
		initialOverrides?.initialBalance,
		initialOverrides?.initialTotalDeposited
	);
	entry.realizedPnlDelta += deltas.realizedPnlDelta ?? 0;
	entry.depositedDelta += deltas.depositedDelta ?? 0;
	entry.withdrawnDelta += deltas.withdrawnDelta ?? 0;
	entry.feesPaidDelta += deltas.feesPaidDelta ?? 0;
	entry.fundingPaidDelta += deltas.fundingPaidDelta ?? 0;
}

export function queueOrderAction(action: ExchangeDatabaseAction) {
	if (activeStaging) {
		activeStaging.orderActions.push(action);
	} else {
		databaseActions.push(action);
	}
}

export function queueTradeAction(action: ExchangeDatabaseAction) {
	if (activeStaging) {
		activeStaging.tradeActions.push(action);
	} else {
		databaseActions.push(action);
	}
}

export function queuePositionAction(action: ExchangeDatabaseAction) {
	if (activeStaging) {
		activeStaging.positionActions.push(action);
	} else {
		databaseActions.push(action);
	}
}

export function queueFinancialRecordAction(action: ExchangeDatabaseAction) {
	if (activeStaging) {
		activeStaging.financialRecordActions.push(action);
	} else {
		databaseActions.push(action);
	}
}

export function queueUserAction(action: ExchangeDatabaseAction) {
	if (activeStaging) {
		activeStaging.userActions.push(action);
	} else {
		databaseActions.push(action);
	}
}

export function queueCandleAction(action: ExchangeDatabaseAction) {
	if (activeStaging) {
		activeStaging.candleActions.push(action);
	} else {
		databaseActions.push(action);
	}
}

function assembleDatabaseActions(ctx: ExchangeStagingContext): Array<ExchangeDatabaseAction> {
	const ensurePortfolioActions: Array<ExchangeDatabaseAction> = [];
	const syncPortfolioActions: Array<ExchangeDatabaseAction> = [];

	for (const delta of ctx.portfolioDeltas.values()) {
		ensurePortfolioActions.push(async (tx) => {
			const pf = await ensurePortfolioInDB(
				{
					id: delta.user.id,
					portfolioId: delta.user.portfolioId ?? null,
					usdc: delta.initialBalance,
					total_deposit: delta.initialTotalDeposited,
				},
				tx
			);
			if (pf?.id) {
				delta.user.portfolioId = pf.id;
			}
			return pf;
		});
		syncPortfolioActions.push(buildPortfolioSyncAction(delta));
	}

	return [
		...ensurePortfolioActions,
		...ctx.orderActions,
		...ctx.tradeActions,
		...ctx.positionActions,
		...ctx.financialRecordActions,
		...ctx.userActions,
		...syncPortfolioActions,
		...ctx.candleActions,
		...databaseActions,
	];
}

// Serialized & transactionally consistent exchange operation runner with rollback on DB failure.
export async function runExchangeOperation(operation: () => Promise<void> | void) {
	const run = async () => {
		const usersSnapshot = snapshotUsersState();
		const orderbooksSnapshot = snapshotOrderbooks();
		const candlesSnapshot = snapshotCandles();
		const processedTradesSnapshot = snapshotProcessedTradeLegs();

		databaseActions = [];
		const staging = createEmptyStaging();
		activeStaging = staging;

		try {
			await operation();
			const actionsToCommit = assembleDatabaseActions(staging);
			await pushToDatabase(actionsToCommit);
			respondToSubscribers();
		} catch (err) {
			const orderLookup = restoreUsersState(usersSnapshot);
			restoreOrderbooks(orderbooksSnapshot, orderLookup);
			restoreCandles(candlesSnapshot);
			restoreProcessedTradeLegs(processedTradesSnapshot);
			clearAllResponses();
			databaseActions = [];
			throw err;
		} finally {
			activeStaging = null;
		}
	};

	const resultPromise = operationQueue.then(run, run);
	operationQueue = resultPromise.then(
		() => undefined,
		() => undefined
	);
	return resultPromise;
}

export async function placeOrder(clientOrder: PlaceOrder, userId: User["id"]) {
	await runExchangeOperation(() => {
		const order = {
			...clientOrder,
			createdAt: new Date(Date.now()),
			updatedAt: new Date(Date.now()),
			status: Order_Status.OPEN,
			filled_quantity: 0,
			average_filled_price: 0,
			id: uuid(),
			userId,
			price: clientOrder.price ?? null,
		};

		// place order
		matchingEngine(order, false);
	});
}

export async function executeOrderCancellation(userId: User["id"], orderId: Order["id"]) {
	await runExchangeOperation(() => {
		cancelOrder(userId, orderId);
	});
}

const CANCEL_BATCH_SIZE = 10;

export async function cancelAllUserOrders(userId: User["id"]) {
	const orderIds = Array.from(getUser(userId).orders.keys());
	for (let i = 0; i < orderIds.length; i += CANCEL_BATCH_SIZE) {
		const batch = orderIds.slice(i, i + CANCEL_BATCH_SIZE);
		await runExchangeOperation(() => {
			for (const orderId of batch) {
				cancelOrder(userId, orderId);
			}
		});
	}
}

/**
 * Validates ownership and executes a partial or full position close atomically inside
 * the serialized exchange queue so concurrent close requests cannot over-close.
 */
export async function closePortfolioPosition(
	userId: User["id"],
	positionId: Position["id"],
	options?: { quantity?: number; type?: Order_Type; price?: number; idempotencyKey?: string }
) {
	const rawIdempotencyKey = options?.idempotencyKey?.trim();
	const scopedKey = rawIdempotencyKey ? `${userId}:${positionId}:${rawIdempotencyKey}` : null;

	if (scopedKey) {
		pruneIdempotencyCache(Date.now());
		const cached = closePositionIdempotencyCache.get(scopedKey);
		if (cached) {
			return cached.order;
		}
	}

	let executedOrder: Order | PlaceOrder | undefined;
	let setCacheHere = false;
	try {
		await runExchangeOperation(async () => {
			if (scopedKey) {
				const cached = closePositionIdempotencyCache.get(scopedKey);
				if (cached) {
					executedOrder = cached.order;
					return;
				}
			}

			const { closeOrder } = await validateAndBuildClosePositionOrder(userId, positionId, options);
			const order: Order = {
				...closeOrder,
				createdAt: new Date(Date.now()),
				updatedAt: new Date(Date.now()),
				status: Order_Status.OPEN,
				filled_quantity: 0,
				average_filled_price: 0,
				id: uuid(),
				userId,
				price: closeOrder.price ?? null,
			};
			executedOrder = matchingEngine(order, false) ?? order;

			if (scopedKey) {
				closePositionIdempotencyCache.set(scopedKey, {
					timestamp: Date.now(),
					order: executedOrder,
				});
				setCacheHere = true;
			}
		});
	} catch (err) {
		if (scopedKey && setCacheHere) {
			closePositionIdempotencyCache.delete(scopedKey);
		}
		throw err;
	}
	return executedOrder!;
}

/**
 * Executes a deposit or withdrawal transactionally across User, Portfolio, and Financial_Record.
 */
export async function executeDeposit(userId: User["id"], rawAmount: number) {
	await runExchangeOperation(() => {
		const curUser = getUser(userId);
		const initialBalance = curUser.usdc;
		const initialTotalDeposited = curUser.total_deposit;

		const amount = rawAmount;
		if (amount === 0) {
			return;
		}
		if (amount < 0) {
			const { unrealizedPnl } = calculateTotalUnrealizedPnl(curUser.positions.values());
			const accountEquity = calculateAccountEquity(curUser.usdc, unrealizedPnl, curUser.funding_unpaid);
			const availableBalance = calculateAvailableBalance(
				accountEquity,
				curUser.initialMargin + curUser.orderMargin
			);
			const maxWithdrawable = Math.max(0, Math.min(curUser.usdc, availableBalance));
			if (Math.abs(amount) > maxWithdrawable + QUANTITY_EPSILON) {
				throw new AppError("Insufficient available balance for withdrawal.", 422);
			}
		}

		deposit(curUser, amount);
		recordPortfolioDelta(
			curUser,
			amount > 0 ? { depositedDelta: amount } : { withdrawnDelta: Math.abs(amount) },
			{ initialBalance, initialTotalDeposited }
		);
		queueUserAction((tx) => depositInDB(userId, amount, tx));
		queueFinancialRecordAction(
			buildFinancialRecordAction(
				{
					userId,
					portfolioId: curUser.portfolioId ?? null,
					type: amount > 0 ? Financial_Record_Type.DEPOSIT : Financial_Record_Type.WITHDRAWAL,
					amount,
					balance_after: curUser.usdc,
					description: amount > 0 ? "Account deposit" : "Account withdrawal",
					initialAccountBalance: initialBalance,
					initialTotalDeposited,
				},
				curUser
			)
		);
		addAccountMetricResponse(curUser);
	});
}

/**
 * Idempotently processes an executed Trade against buyer and seller portfolios,
 * positions, and financial records. Prevents duplicate processing across retries/replays.
 */
export async function processExecutedTrade(params: {
	trade: Trade;
	buyerLeverage: number;
	sellerLeverage: number;
	buyerIsMaker?: boolean;
	sellerIsMaker?: boolean;
	buyerOrderId?: Order["id"] | null;
	sellerOrderId?: Order["id"] | null;
}): Promise<{ buyerProcessed: boolean; sellerProcessed: boolean }> {
	const {
		trade,
		buyerLeverage,
		sellerLeverage,
		buyerIsMaker = false,
		sellerIsMaker = false,
		buyerOrderId = null,
		sellerOrderId = null,
	} = params;

	const buyerLegKey = makeTradeLegKey(trade.id, trade.buyerId, buyerOrderId ?? Side.BID);
	const sellerLegKey = makeTradeLegKey(trade.id, trade.sellerId, sellerOrderId ?? Side.ASK);

	// Check database ledger in case in-memory state was reset across restarts
	if (!hasProcessedTradeLeg(buyerLegKey)) {
		const existingBuyerRecord = await findExistingTradeFinancialRecordInDB({
			tradeId: trade.id,
			userId: trade.buyerId,
			...(buyerOrderId !== null ? { orderId: buyerOrderId } : {}),
		});
		if (existingBuyerRecord) {
			markTradeLegProcessed(buyerLegKey);
		}
	}

	if (!hasProcessedTradeLeg(sellerLegKey)) {
		const existingSellerRecord = await findExistingTradeFinancialRecordInDB({
			tradeId: trade.id,
			userId: trade.sellerId,
			...(sellerOrderId !== null ? { orderId: sellerOrderId } : {}),
		});
		if (existingSellerRecord) {
			markTradeLegProcessed(sellerLegKey);
		}
	}

	let buyerProcessed = false;
	let sellerProcessed = false;

	await runExchangeOperation(() => {
		const legs: Array<{
			userId: User["id"];
			side: Side;
			leverage: number;
			isMaker: boolean;
			orderId: Order["id"] | null;
			onProcessed: () => void;
		}> = [
			{
				userId: trade.buyerId,
				side: Side.BID,
				leverage: buyerLeverage,
				isMaker: buyerIsMaker,
				orderId: buyerOrderId,
				onProcessed: () => {
					buyerProcessed = true;
				},
			},
			{
				userId: trade.sellerId,
				side: Side.ASK,
				leverage: sellerLeverage,
				isMaker: sellerIsMaker,
				orderId: sellerOrderId,
				onProcessed: () => {
					sellerProcessed = true;
				},
			},
		];

		for (const leg of legs) {
			if (!isUser(leg.userId)) continue;
			const user = getUser(leg.userId);
			const initialBalance = user.usdc;
			const initialTotalDeposited = user.total_deposit;
			const result = applyTradeLegToUserPortfolio({
				trade,
				user,
				side: leg.side,
				leverage: leg.leverage,
				isMaker: leg.isMaker,
				orderId: leg.orderId,
			});

			if (result.duplicate) continue;

			leg.onProcessed();
			touchUserPortfolioDelta(user, initialBalance, initialTotalDeposited);
			for (const action of result.positionActions) {
				queuePositionAction(action);
			}
			for (const rec of result.financialRecords) {
				queueFinancialRecordAction(buildFinancialRecordAction(rec, user));
			}
			if (result.balanceDelta !== 0) {
				queueUserAction((tx) => appendUserBalanceInDB(user.id, result.balanceDelta, tx));
			}
			recordPortfolioDelta(
				user,
				{
					realizedPnlDelta: result.realizedPnlDelta,
					feesPaidDelta: result.feesPaidDelta,
				},
				{ initialBalance, initialTotalDeposited }
			);
		}
	});

	return { buyerProcessed, sellerProcessed };
}

async function liquidateUser(user: UserWithPositionsAndOpenOrders) {
	await runExchangeOperation(() => {
		const initialBalance = user.usdc;
		const initialTotalDeposited = user.total_deposit;
		touchUserPortfolioDelta(user, initialBalance, initialTotalDeposited);

		// canceling orders.
		for (const [orderId] of user.orders) {
			cancelOrder(user.id, orderId);
		}

		// making order for closing the position.
		for (const [assetId, position] of user.positions) {
			const order: Order = {
				id: uuid(),
				type: Order_Type.MARKET,
				status: Order_Status.OPEN,
				side: position.side === Side.ASK ? Side.BID : Side.ASK,
				price: null,
				quantity: position.quantity,
				filled_quantity: 0,
				average_filled_price: 0,
				assetId: assetId,
				userId: position.userId,
				leverage: position.leverage,
				createdAt: new Date(Date.now()),
				updatedAt: new Date(Date.now()),
			};

			matchingEngine(order, true);
		}

		const balanceBeforeLiquidation = user.usdc;
		// adding this at the end because ultimately whatever happens, however user's account metric changes, his ultimate metric at the end should be this.
		user.usdc = 0;
		user.orderMargin = 0;
		user.initialMargin = 0;
		user.maintenanceMargin = 0;
		user.funding_unpaid = 0;

		if (balanceBeforeLiquidation !== 0) {
			recordPortfolioDelta(user, { realizedPnlDelta: -balanceBeforeLiquidation });
			queueFinancialRecordAction(
				buildFinancialRecordAction(
					{
						userId: user.id,
						portfolioId: user.portfolioId ?? null,
						type: Financial_Record_Type.LIQUIDATION,
						amount: -balanceBeforeLiquidation,
						balance_after: 0,
						description: "Account liquidation settlement",
						initialAccountBalance: initialBalance,
						initialTotalDeposited,
					},
					user
				)
			);
		}

		addAccountMetricResponse(user);
		queueUserAction((tx) => liquidateUserInDB(user.id, tx));
	});
}

export async function checkLiquidation() {
	const users = getAllUsers();
	for (const [, user] of users) {
		const { unrealizedPnl } = calculateTotalUnrealizedPnl(user.positions.values());
		const accountEquity = calculateAccountEquity(user.usdc, unrealizedPnl, user.funding_unpaid);
		if (accountEquity < user.maintenanceMargin) {
			await liquidateUser(user);
		}
	}
}