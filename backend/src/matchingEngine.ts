import {
	Asset,
	Financial_Record_Type,
	Order,
	Order_Status,
	Position,
	Position_Close_Type,
	Side,
	Trade,
	User,
} from "./generated/prisma/client.js";
import { calculateMarginAndCheckLiquidity } from "./marginRequirement.js";
import { AppError } from "../../shared/error.mjs";
import config from "../../shared/config.mjs";
import {
	calculateFee,
	calculateMaintenanceMargin,
	calculateMarginWithFee,
	calculateMarginWithoutFee,
	calculateUserPnl,
} from "./utils.js";
import {
	calculateAccountEquity,
	calculateAvailableBalance,
	calculatePositionRealizedPnl,
	tryGetMarkPrice,
} from "./services/portfolioCalculationService.js";
import {
	addClosedPositionToDB,
	addOrderToDB,
	addPositionToDB,
	addTradeToDB,
	appendUserBalanceInDB,
	deletePositionFromDB,
	updateLatestCandleToDB,
	updateOrderInDB,
	updatePositionInDB,
} from "./database.js";
import { v4 as uuid } from "uuid";
import { resolutionInfo } from "../../shared/data.mjs";
import {
	databaseActions,
	deferPositionDelete,
	markUserPortfolioTouched,
	recordFinancialEvent,
} from "./exchangeController.js";
import {
	addAccountMetricResponse,
	addOrderDiffResponse,
	addOrderbookDiffResponse,
	addPositionResponse,
	addTradeResponse,
} from "./webSocket/utils.js";
import { OrderWithRequiredPrice } from "../../shared/types.mjs";
import {
	addOrderToUser,
	adjustInitialMargin,
	adjustMaintainanceMargin,
	adjustOrderMargin,
	removePositionFromUser,
	getOrderOfUser,
	getPositionOfUser,
	getUser,
	removeOrderFromUser,
	addPositionToUser,
	adjustUsdc,
} from "./store/userStore.js";
import { addOrderToOrderbook, getOrderbook, removeOrderFromOrderbook } from "./store/orderbookStore.js";
import { adjustCandle, getLatestCandle } from "./store/candleStore.js";
import { UserWithPositionsAndOpenOrders } from "./types.js";

function createOrder(order: OrderWithRequiredPrice, average_filled_price: number, filled_quantity: number) {
	const remaining_quantity = order.quantity - filled_quantity;
	const user = getUser(order.userId);
	if (order.price && remaining_quantity) {
		const margin = calculateMarginWithFee(order.price, remaining_quantity, order.leverage, config.maker_fee);

		adjustOrderMargin(user, margin);
		addAccountMetricResponse(user);

		order.filled_quantity = filled_quantity;
		order.average_filled_price = average_filled_price;

		addOrderToUser(user, order);
		addOrderToOrderbook(order);
		addOrderbookDiffResponse(order.assetId, order.side, order.price, remaining_quantity);
	} else {
		order.filled_quantity = filled_quantity;
		order.average_filled_price = average_filled_price;
		order.status = Order_Status.FILLED;
	}
	markUserPortfolioTouched(user.id);
	databaseActions.push(() => addOrderToDB(order));
	addOrderDiffResponse(order);
}

function decreaseOrder(userId: User["id"], orderId: Order["id"], fill: number) {
	if (fill <= 0) return;
	const user = getUser(userId);
	const order = getOrderOfUser(user, orderId);
	if (order.status !== Order_Status.OPEN) return;

	const margin = calculateMarginWithFee(order.price, fill, order.leverage, config.maker_fee);

	adjustOrderMargin(user, -margin);
	removeOrderFromOrderbook(order);
	removeOrderFromUser(user, orderId);

	const total_filled_quantity = order.filled_quantity + fill;
	const average_filled_price =
		(order.filled_quantity * order.average_filled_price + fill * order.price) / total_filled_quantity;

	order.filled_quantity = total_filled_quantity;
	order.average_filled_price = average_filled_price;

	if (total_filled_quantity < order.quantity) {
		addOrderToOrderbook(order);
		addOrderToUser(user, order);
	} else {
		order.status = Order_Status.FILLED;
	}

	markUserPortfolioTouched(userId);
	addOrderbookDiffResponse(order.assetId, order.side, order.price, -fill);
	addAccountMetricResponse(getUser(userId));
	addOrderDiffResponse(order);
	databaseActions.push(() => updateOrderInDB(order));
}

export function cancelOrder(userId: User["id"], orderId: Order["id"]) {
	const user = getUser(userId);
	const order = user.orders.get(orderId);
	if (!order || order.status !== Order_Status.OPEN) return;

	const remaining_quantity = order.quantity - order.filled_quantity;
	const margin = calculateMarginWithFee(order.price, remaining_quantity, order.leverage, config.maker_fee);
	adjustOrderMargin(user, -margin);

	removeOrderFromOrderbook(order);
	removeOrderFromUser(user, orderId);

	order.status = Order_Status.CANCELLED;

	markUserPortfolioTouched(userId);
	addOrderbookDiffResponse(order.assetId, order.side, order.price, -remaining_quantity);
	addAccountMetricResponse(getUser(userId));
	addOrderDiffResponse(order);
	databaseActions.push(() => updateOrderInDB(order));
}

function makeTrade(
	price: number,
	quantity: number,
	assetId: string,
	buyerId: User["id"],
	sellerId: User["id"]
): Trade {
	const trade: Trade = {
		id: uuid(),
		buyerId,
		sellerId,
		price,
		quantity,
		assetId,
		createdAt: new Date(Date.now()),
	};

	for (const resolution of resolutionInfo.keys()) {
		adjustCandle(assetId, resolution, trade);
		const candle = getLatestCandle(assetId, resolution);
		databaseActions.push(() => updateLatestCandleToDB(assetId, resolution, candle));
	}

	databaseActions.push(() => addTradeToDB(trade));
	addTradeResponse(trade);
	return trade;
}

function closeLiquidatedPosition(userId: User["id"], assetId: Asset["id"], fallbackExitPrice: number) {
	const user = getUser(userId);
	const position = getPositionOfUser(user, assetId);
	if (!position || position.quantity <= 0) return;

	const exitPrice = tryGetMarkPrice(assetId) ?? fallbackExitPrice;
	const { grossPnl } = calculatePositionRealizedPnl(
		position.side,
		position.quantity,
		position.average_price,
		exitPrice
	);

	const closedRecord = {
		id: uuid(),
		userId: user.id,
		portfolioId: position.portfolioId,
		assetId: position.assetId,
		side: position.side,
		entry_price: position.average_price,
		exit_price: exitPrice,
		quantity: position.quantity,
		leverage: position.leverage,
		realized_pnl: grossPnl,
		fees: 0,
		close_type: Position_Close_Type.LIQUIDATION,
		closedAt: new Date(Date.now()),
	};
	databaseActions.push(() => addClosedPositionToDB(closedRecord));

	position.quantity = 0;
	position.average_price = 0;
	position.updatedAt = new Date(Date.now());

	removePositionFromUser(user, assetId);
	deferPositionDelete(position.id, () => deletePositionFromDB(position));
	addPositionResponse(position);
}

function realizeClosedPortion(
	user: UserWithPositionsAndOpenOrders,
	position: Position,
	closedQuantity: number,
	exitPrice: number,
	fee: number,
	closeType: Position_Close_Type,
	meta?: { orderId?: string; tradeId?: string }
): number {
	adjustMaintainanceMargin(user, -calculateMaintenanceMargin(position.average_price, closedQuantity));
	adjustInitialMargin(
		user,
		-calculateMarginWithoutFee(position.average_price, closedQuantity, position.leverage)
	);

	const { grossPnl } = calculatePositionRealizedPnl(
		position.side,
		closedQuantity,
		position.average_price,
		exitPrice
	);

	// adjustUsdc subtracts its argument from user.usdc, so pass -grossPnl to credit profit / debit loss.
	adjustUsdc(user, -grossPnl);
	databaseActions.push(() => appendUserBalanceInDB(user.id, grossPnl));
	markUserPortfolioTouched(user.id, { realizedPnlDelta: grossPnl });

	recordFinancialEvent({
		userId: user.id,
		type: Financial_Record_Type.REALIZED_PNL,
		amount: grossPnl,
		balanceAfter: user.usdc,
		assetId: position.assetId,
		orderId: meta?.orderId ?? null,
		tradeId: meta?.tradeId ?? null,
		positionId: position.id,
		description: `Realized PnL on ${closeType.toLowerCase()} position close`,
	});

	const closedRecord = {
		id: uuid(),
		userId: user.id,
		portfolioId: position.portfolioId,
		assetId: position.assetId,
		side: position.side,
		entry_price: position.average_price,
		exit_price: exitPrice,
		quantity: closedQuantity,
		leverage: position.leverage,
		realized_pnl: grossPnl,
		fees: fee,
		close_type: closeType,
		closedAt: new Date(Date.now()),
	};
	databaseActions.push(() => addClosedPositionToDB(closedRecord));

	return grossPnl;
}

function makePosition(
	userId: User["id"],
	assetId: Asset["id"],
	side: Side,
	quantity: number,
	price: number,
	leverage: number,
	is_maker: boolean,
	meta?: { orderId?: string; tradeId?: string }
) {
	if (quantity <= 0) return;

	const user = getUser(userId);
	const position = getPositionOfUser(user, assetId);
	const fee = calculateFee(price, quantity, leverage, is_maker ? config.maker_fee : config.taker_fee);
	adjustUsdc(user, fee);
	addAccountMetricResponse(user);
	databaseActions.push(() => appendUserBalanceInDB(user.id, -fee));
	markUserPortfolioTouched(user.id, { feesDelta: fee });

	const feeTargetPositionId = position ? position.id : uuid();

	if (!position) {
		adjustMaintainanceMargin(user, calculateMaintenanceMargin(price, quantity));
		adjustInitialMargin(user, calculateMarginWithoutFee(quantity, price, leverage));
		addAccountMetricResponse(user);

		const newPosition: Position = {
			id: feeTargetPositionId,
			side,
			assetId,
			userId: user.id,
			portfolioId: null,
			average_price: price,
			quantity,
			leverage,
			realized_pnl: 0,
			createdAt: new Date(Date.now()),
			updatedAt: new Date(Date.now()),
		};
		addPositionToUser(user, newPosition);
		databaseActions.push(() => addPositionToDB(newPosition));
		addPositionResponse(newPosition);

		if (fee > 0) {
			recordFinancialEvent({
				userId: user.id,
				type: Financial_Record_Type.TRADING_FEE,
				amount: -fee,
				balanceAfter: user.usdc,
				assetId,
				orderId: meta?.orderId ?? null,
				tradeId: meta?.tradeId ?? null,
				positionId: newPosition.id,
				description: is_maker ? "Maker trading fee" : "Taker trading fee",
			});
		}
		return;
	}

	if (fee > 0) {
		recordFinancialEvent({
			userId: user.id,
			type: Financial_Record_Type.TRADING_FEE,
			amount: -fee,
			balanceAfter: user.usdc,
			assetId,
			orderId: meta?.orderId ?? null,
			tradeId: meta?.tradeId ?? null,
			positionId: position.id,
			description: is_maker ? "Maker trading fee" : "Taker trading fee",
		});
	}

	if (position.side === side) {
		adjustMaintainanceMargin(user, calculateMaintenanceMargin(price, quantity));
		adjustInitialMargin(user, calculateMarginWithoutFee(quantity, price, leverage));

		const new_quantity = position.quantity + quantity;
		const new_average_price = (position.average_price * position.quantity + price * quantity) / new_quantity;

		position.quantity = new_quantity;
		position.average_price = new_average_price;
		position.updatedAt = new Date(Date.now());

		databaseActions.push(() => updatePositionInDB(position));
		addPositionResponse(position);
		addAccountMetricResponse(user);
		return;
	}

	if (position.quantity > quantity) {
		const realizedPnl = realizeClosedPortion(
			user,
			position,
			quantity,
			price,
			fee,
			Position_Close_Type.PARTIAL,
			meta
		);

		position.quantity -= quantity;
		position.realized_pnl += realizedPnl;
		position.updatedAt = new Date(Date.now());

		databaseActions.push(() => updatePositionInDB(position));
		addPositionResponse(position);
		addAccountMetricResponse(user);
	} else if (position.quantity === quantity) {
		const realizedPnl = realizeClosedPortion(
			user,
			position,
			quantity,
			price,
			fee,
			Position_Close_Type.FULL,
			meta
		);

		position.quantity = 0;
		position.average_price = 0;
		position.realized_pnl += realizedPnl;
		position.updatedAt = new Date(Date.now());

		deferPositionDelete(position.id, () => deletePositionFromDB(position));
		addPositionResponse(position);
		addAccountMetricResponse(user);
		removePositionFromUser(user, assetId);
	} else {
		const oppositeQuantity = quantity - position.quantity;

		realizeClosedPortion(
			user,
			position,
			position.quantity,
			price,
			fee,
			Position_Close_Type.FLIP,
			meta
		);

		adjustMaintainanceMargin(user, calculateMaintenanceMargin(price, oppositeQuantity));
		adjustInitialMargin(user, calculateMarginWithoutFee(oppositeQuantity, price, leverage));

		position.quantity = oppositeQuantity;
		position.average_price = price;
		position.leverage = leverage;
		position.realized_pnl = 0;
		position.updatedAt = new Date(Date.now());
		position.side = side;

		databaseActions.push(() => updatePositionInDB(position));
		addPositionResponse(position);
		addAccountMetricResponse(user);
	}
}

export function matchingEngine(order: Order, isLiquidation: Boolean = false) {
	const user = getUser(order.userId);
	const marginRequired = calculateMarginAndCheckLiquidity(order);

	const existingPosition = getPositionOfUser(user, order.assetId);
	const isReducingOnly = Boolean(
		existingPosition &&
			existingPosition.side !== order.side &&
			order.quantity <= existingPosition.quantity
	);

	if (!isLiquidation && !isReducingOnly) {
		const accountEquity = calculateAccountEquity(user.usdc, calculateUserPnl(user), user.funding_unpaid);
		const availableMargin = calculateAvailableBalance(accountEquity, user.initialMargin + user.orderMargin);
		if (availableMargin < marginRequired) {
			throw new AppError(`You doesn't have enough margin for the trade.`, 422);
		}
	}

	const orderbook = getOrderbook(order.assetId);
	const isAsk = order.side === Side.ASK;
	const orderPrice = order.price || (isAsk ? 0 : Number.MAX_SAFE_INTEGER);
	const restingOrders = isAsk
		? orderbook.bidOrderbook.orders.keys
		: orderbook.askOrderbook.orders.keys;

	let remainingQuantity = order.quantity;
	let currentPositionSize = 0;
	let filledQuantity = 0;
	const takerTradeIds: string[] = [];

	for (const restingOrder of restingOrders) {
		const restingRemaining = restingOrder.quantity - restingOrder.filled_quantity;
		if (restingRemaining <= 0) continue;

		const canMatch = isAsk ? orderPrice <= restingOrder.price : orderPrice >= restingOrder.price;
		if (!canMatch) {
			break;
		}

		const fill = Math.min(remainingQuantity, restingRemaining);
		filledQuantity += fill;
		currentPositionSize += fill * restingOrder.price;
		remainingQuantity -= fill;

		decreaseOrder(restingOrder.userId, restingOrder.id, fill);

		const buyerId = isAsk ? restingOrder.userId : order.userId;
		const sellerId = isAsk ? order.userId : restingOrder.userId;
		const trade = makeTrade(restingOrder.price, fill, order.assetId, buyerId, sellerId);
		takerTradeIds.push(trade.id);

		makePosition(
			restingOrder.userId,
			restingOrder.assetId,
			restingOrder.side,
			fill,
			restingOrder.price,
			restingOrder.leverage,
			true,
			{ orderId: restingOrder.id, tradeId: trade.id }
		);

		if (remainingQuantity === 0) {
			break;
		}
	}

	const average_filled_price = filledQuantity > 0 ? currentPositionSize / filledQuantity : 0;

	if (filledQuantity > 0) {
		if (isLiquidation) {
			closeLiquidatedPosition(user.id, order.assetId, average_filled_price);
		} else {
			makePosition(
				user.id,
				order.assetId,
				order.side,
				filledQuantity,
				average_filled_price,
				order.leverage,
				false,
				{
					orderId: order.id,
					tradeId: takerTradeIds.length === 1 ? takerTradeIds[0] : undefined,
				}
			);
		}
	}

	createOrder({ ...order, price: orderPrice }, average_filled_price, filledQuantity);
}
