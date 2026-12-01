import {
	Financial_Record_Type,
	Order,
	Order_Status,
	Order_Type,
	Position,
	PrismaPromise,
	Side,
	User,
} from "./generated/prisma/client.js";
import {
	addFinancialRecordToDB,
	ensurePortfolioInDB,
	liquidateUserInDB,
	PendingFinancialRecordInput,
	PortfolioSyncDeltas,
	pushToDatabase,
	syncPortfolioSnapshotInDB,
} from "./database.js";
import { cancelOrder, matchingEngine } from "./matchingEngine.js";
import { addAccountMetricResponse, respondToSubscribers } from "./webSocket/utils.js";
import { UserWithPositionsAndOpenOrders } from "./types.js";
import { v4 as uuid } from "uuid";
import { ClosePositionResponse, PlaceOrder } from "../../shared/types.mjs";
import { getAllUsers, getPositionOfUser, getUser } from "./store/userStore.js";
import {
	calculateAccountEquity,
	calculateAvailableBalance,
	calculateTotalUnrealizedPnl,
	calculateTradingFee,
} from "./services/portfolioCalculationService.js";
import { getPortfolioSummary } from "./portfolio.js";
import { AppError } from "../../shared/error.mjs";

export let databaseActions: Array<() => PrismaPromise<any>> = [];

let deferredDeleteActions: Array<() => PrismaPromise<any>> = [];
const touchedUsers = new Set<User["id"]>();
const portfolioDeltas = new Map<User["id"], PortfolioSyncDeltas>();
const pendingFinancialRecords: PendingFinancialRecordInput[] = [];
const deletedPositionIds = new Set<Position["id"]>();

let operationQueue: Promise<void> = Promise.resolve();

const IDEMPOTENCY_TTL_MS = 5 * 60 * 1000;
const closePositionIdempotencyCache = new Map<
	string,
	{ timestamp: number; response: ClosePositionResponse }
>();

function resetOperationContext(): void {
	databaseActions = [];
	deferredDeleteActions = [];
	touchedUsers.clear();
	portfolioDeltas.clear();
	pendingFinancialRecords.length = 0;
	deletedPositionIds.clear();
}

export function markUserPortfolioTouched(userId: User["id"], deltas?: PortfolioSyncDeltas): void {
	touchedUsers.add(userId);
	if (!deltas) return;

	const current = portfolioDeltas.get(userId) ?? {};
	portfolioDeltas.set(userId, {
		realizedPnlDelta: (current.realizedPnlDelta ?? 0) + (deltas.realizedPnlDelta ?? 0),
		feesDelta: (current.feesDelta ?? 0) + (deltas.feesDelta ?? 0),
		depositedDelta: (current.depositedDelta ?? 0) + (deltas.depositedDelta ?? 0),
		withdrawnDelta: (current.withdrawnDelta ?? 0) + (deltas.withdrawnDelta ?? 0),
		fundingDelta: (current.fundingDelta ?? 0) + (deltas.fundingDelta ?? 0),
	});
}

export function recordFinancialEvent(record: PendingFinancialRecordInput): void {
	touchedUsers.add(record.userId);
	pendingFinancialRecords.push(record);
}

export function deferPositionDelete(positionId: Position["id"], action: () => PrismaPromise<any>): void {
	deletedPositionIds.add(positionId);
	deferredDeleteActions.push(action);
}

function buildTransactionalActions(): Array<() => PrismaPromise<any>> {
	const preActions: Array<() => PrismaPromise<any>> = [];
	const postActions: Array<() => PrismaPromise<any>> = [];

	for (const userId of touchedUsers) {
		const user = getUser(userId);
		const deltas = portfolioDeltas.get(userId);
		preActions.push(() => ensurePortfolioInDB(user, deltas));

		const { unrealizedPnl } = calculateTotalUnrealizedPnl(user.positions.values());
		const lockedMargin = user.initialMargin + user.orderMargin;
		const totalEquity = calculateAccountEquity(user.usdc, unrealizedPnl, user.funding_unpaid);
		const availableBalance = calculateAvailableBalance(totalEquity, lockedMargin);

		postActions.push(() =>
			syncPortfolioSnapshotInDB(
				user,
				{
					account_balance: user.usdc,
					available_balance: availableBalance,
					locked_margin: lockedMargin,
					maintenance_margin: user.maintenanceMargin,
					unrealized_pnl: unrealizedPnl,
				},
				deltas
			)
		);
	}

	for (const record of pendingFinancialRecords) {
		const sanitizedRecord =
			record.positionId && deletedPositionIds.has(record.positionId)
				? { ...record, positionId: null }
				: record;
		postActions.push(() => addFinancialRecordToDB(sanitizedRecord));
	}

	return [...preActions, ...databaseActions, ...postActions, ...deferredDeleteActions];
}

/**
 * Runs an exchange state mutation inside a serialized mutex and pushes all
 * resulting database updates (orders, trades, positions, portfolio snapshots,
 * and financial records) in a single Prisma transaction.
 */
export function runExchangeOperation(operation: () => void): Promise<void> {
	const run = operationQueue.then(async () => {
		resetOperationContext();
		operation();
		const allActions = buildTransactionalActions();
		await pushToDatabase(allActions);
		respondToSubscribers();
	});
	operationQueue = run.catch(() => {});
	return run;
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

		matchingEngine(order, false);
	});
}

export async function executeOrderCancellation(userId: User["id"], orderId: Order["id"]) {
	await runExchangeOperation(() => {
		cancelOrder(userId, orderId);
	});
}

export async function cancelAllUserOrders(userId: User["id"]) {
	await runExchangeOperation(() => {
		const user = getUser(userId);
		for (const orderId of Array.from(user.orders.keys())) {
			cancelOrder(userId, orderId);
		}
	});
}

function pruneIdempotencyCache(now: number): void {
	for (const [key, entry] of closePositionIdempotencyCache) {
		if (now - entry.timestamp > IDEMPOTENCY_TTL_MS) {
			closePositionIdempotencyCache.delete(key);
		}
	}
}

export type ClosePositionOptions = {
	assetId?: string;
	positionId?: string;
	quantity?: number;
	idempotencyKey?: string;
};

/**
 * Closes all or part of an authenticated user's open position via a market order
 * in the opposite direction, keeping portfolio, realized PnL, fees, and closed
 * position history consistent inside one transactional operation.
 */
export async function closePosition(
	userId: User["id"],
	options: ClosePositionOptions
): Promise<ClosePositionResponse> {
	const now = Date.now();
	pruneIdempotencyCache(now);

	const cacheKey = options.idempotencyKey ? `${userId}:${options.idempotencyKey}` : null;
	if (cacheKey) {
		const cached = closePositionIdempotencyCache.get(cacheKey);
		if (cached) {
			return cached.response;
		}
	}

	let closedQuantity = 0;
	let remainingQuantity = 0;
	let balanceBefore = 0;
	let realizedPnlGross = 0;
	let feesCharged = 0;

	await runExchangeOperation(() => {
		const user = getUser(userId);
		let position: Position | undefined;

		if (options.positionId) {
			for (const candidate of user.positions.values()) {
				if (candidate.id === options.positionId) {
					position = candidate;
					break;
				}
			}
		} else if (options.assetId) {
			position = getPositionOfUser(user, options.assetId);
		}

		if (!position || position.userId !== userId || position.quantity <= 0) {
			throw new AppError("No open position found to close.", 404);
		}

		const closeQty = options.quantity ?? position.quantity;
		if (!Number.isFinite(closeQty) || closeQty <= 0) {
			throw new AppError("Close quantity must be greater than zero.", 422);
		}
		if (closeQty > position.quantity) {
			throw new AppError(
				`Cannot close more than the current position size (${position.quantity}).`,
				422
			);
		}

		balanceBefore = user.usdc;
		const entryPrice = position.average_price;
		const leverage = position.leverage;
		const assetId = position.assetId;

		const closeOrder: Order = {
			id: uuid(),
			type: Order_Type.MARKET,
			status: Order_Status.OPEN,
			side: position.side === Side.BID ? Side.ASK : Side.BID,
			price: null,
			quantity: closeQty,
			filled_quantity: 0,
			average_filled_price: 0,
			assetId,
			userId,
			leverage,
			createdAt: new Date(Date.now()),
			updatedAt: new Date(Date.now()),
		};

		matchingEngine(closeOrder, false);

		closedQuantity = closeQty;
		const updatedPos = getPositionOfUser(user, assetId);
		remainingQuantity = updatedPos ? updatedPos.quantity : 0;

		const netBalanceDelta = user.usdc - balanceBefore;
		const deltaEntry = portfolioDeltas.get(userId);
		realizedPnlGross = deltaEntry?.realizedPnlDelta ?? netBalanceDelta;
		feesCharged =
			deltaEntry?.feesDelta ??
			calculateTradingFee(entryPrice, closeQty, leverage, false);
	});

	const portfolio = await getPortfolioSummary(userId);
	const response: ClosePositionResponse = {
		message:
			remainingQuantity === 0
				? "Position closed successfully."
				: "Position partially closed successfully.",
		closedQuantity,
		remainingQuantity,
		realizedPnl: realizedPnlGross,
		fees: feesCharged,
		portfolio,
	};

	if (cacheKey) {
		closePositionIdempotencyCache.set(cacheKey, { timestamp: Date.now(), response });
	}

	return response;
}

async function liquidateUser(user: UserWithPositionsAndOpenOrders) {
	await runExchangeOperation(() => {
		for (const [orderId] of user.orders) {
			cancelOrder(user.id, orderId);
		}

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

		const liquidationLoss = user.usdc - user.funding_unpaid;
		if (liquidationLoss !== 0) {
			recordFinancialEvent({
				userId: user.id,
				type: Financial_Record_Type.LIQUIDATION,
				amount: -liquidationLoss,
				balanceAfter: 0,
				description: "Account liquidated due to maintenance margin breach",
			});
			markUserPortfolioTouched(user.id, { realizedPnlDelta: -liquidationLoss });
		} else {
			markUserPortfolioTouched(user.id);
		}

		user.usdc = 0;
		user.orderMargin = 0;
		user.initialMargin = 0;
		user.maintenanceMargin = 0;
		user.funding_unpaid = 0;
		addAccountMetricResponse(user);
		databaseActions.push(() => liquidateUserInDB(user.id));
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
