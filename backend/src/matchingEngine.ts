import { Asset, Order, Order_Status, Order_Type, Side, Trade, User } from "./generated/prisma/client.js";
import { calculateMarginAndCheckLiquidity } from "./marginRequirement.js";
import { AppError } from "../../shared/error.mjs";
import config from "../../shared/config.mjs";
import { calculateMarginWithFee, calculateUserPnl } from "./utils.js";
import {
	calculateAccountEquity,
	calculateAvailableBalance,
	calculatePositionInitialMargin,
	calculatePositionRealizedPnl,
} from "./services/portfolioCalculationService.js";
import {
	QUANTITY_EPSILON,
	applyTradeLegToUserPortfolio,
	buildFinancialRecordAction,
} from "./portfolio.js";
import {
	addOrderToDB,
	addTradeToDB,
	appendUserBalanceInDB,
	updateLatestCandleToDB,
	updateOrderInDB,
	updatePositionInDB,
} from "./database.js";
import { v4 as uuid } from "uuid";
import { resolutionInfo } from "../../shared/data.mjs";
import {
	queueCandleAction,
	queueFinancialRecordAction,
	queueOrderAction,
	queuePositionAction,
	queueTradeAction,
	queueUserAction,
	recordPortfolioDelta,
	touchUserPortfolioDelta,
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
	adjustOrderMargin,
	getOrderOfUser,
	getPositionOfUser,
	getUser,
	removeOrderFromUser,
	removePositionFromUser,
} from "./store/userStore.js";
import { addOrderToOrderbook, getOrderbook, removeOrderFromOrderbook } from "./store/orderbookStore.js";
import { adjustCandle, getLatestCandle } from "./store/candleStore.js";

function createOrder(order: OrderWithRequiredPrice, average_filled_price: number, filled_quantity: number) {
	const remaining_quantity = order.quantity - filled_quantity;
	if (order.price && remaining_quantity > QUANTITY_EPSILON) {
		// updated userMargin
		const margin = calculateMarginWithFee(order.price, remaining_quantity, order.leverage, config.maker_fee);
		const user = getUser(order.userId);
		touchUserPortfolioDelta(user);

		adjustOrderMargin(user, margin);
		addAccountMetricResponse(user);

		//order
		order.filled_quantity = filled_quantity;
		order.average_filled_price = average_filled_price;

		// updated user orders
		addOrderToUser(user, order);

		// added order to orderbook
		addOrderToOrderbook(order);
		addOrderbookDiffResponse(order.assetId, order.side, order.price, remaining_quantity);
	} else {
		order.filled_quantity = filled_quantity;
		order.average_filled_price = average_filled_price;
		order.status = Order_Status.FILLED;
	}
	const orderSnapshot = { ...order };
	queueOrderAction((tx) => addOrderToDB(orderSnapshot, tx));
	addOrderDiffResponse(order);
	return orderSnapshot;
}

// please remember this order object has come from the user and not from the main order object.
function decreaseOrder(userId: User["id"], orderId: Order["id"], fill: number) {
	const user = getUser(userId);
	touchUserPortfolioDelta(user);
	const order = getOrderOfUser(user, orderId);
	const margin = calculateMarginWithFee(order.price, fill, order.leverage, config.maker_fee); // pure function

	// reducing order margin
	adjustOrderMargin(user, -margin);

	// removing order from orderbook and user.
	removeOrderFromOrderbook(order);
	removeOrderFromUser(user, orderId);

	const total_filled_quantity = order.filled_quantity + fill;
	const average_filled_price = (order.filled_quantity * order.average_filled_price + fill * order.price) / total_filled_quantity;

	order.filled_quantity = total_filled_quantity;
	order.average_filled_price = average_filled_price;

	if (order.quantity - total_filled_quantity > QUANTITY_EPSILON) {
		// adding back order in orderbook and user.
		addOrderToOrderbook(order);
		addOrderToUser(user, order);
	} else {
		// other wise order is filled.
		order.filled_quantity = order.quantity;
		order.status = Order_Status.FILLED;
	}

	// giving responses and update in db.

	// (-) because we are reducing quantity.
	addOrderbookDiffResponse(order.assetId, order.side, order.price, -fill);
	addAccountMetricResponse(getUser(userId));
	addOrderDiffResponse(order);
	const orderSnapshot = { ...order };
	queueOrderAction((tx) => updateOrderInDB(orderSnapshot, tx));
}

export function cancelOrder(userId: User["id"], orderId: Order["id"]) {
	const user = getUser(userId);
	const order = user.orders.get(orderId);
	if (!order || order.status !== Order_Status.OPEN) return;
	touchUserPortfolioDelta(user);
	const remaining_quantity = order.quantity - order.filled_quantity;
	const margin = calculateMarginWithFee(order.price, remaining_quantity, order.leverage, config.maker_fee);
	// reducing order margin
	adjustOrderMargin(user, -margin);

	// removing order from orderbook and user.
	removeOrderFromOrderbook(order);
	removeOrderFromUser(user, orderId);

	// other wise order is filled.
	order.status = Order_Status.CANCELLED;

	// giving responses and update in db.

	// (-) because we are reducing quantity.
	addOrderbookDiffResponse(order.assetId, order.side, order.price, -remaining_quantity);
	addAccountMetricResponse(getUser(userId));
	addOrderDiffResponse(order);
	const orderSnapshot = { ...order };
	queueOrderAction((tx) => updateOrderInDB(orderSnapshot, tx));
}

function makeTrade(price: number, quantity: number, assetId: string, buyerId: User["id"], sellerId: User["id"]): Trade {
	const trade: Trade = {
		id: uuid(),
		buyerId: buyerId,
		sellerId: sellerId,
		price,
		quantity,
		assetId,
		createdAt: new Date(Date.now()),
	};

	// process the candle and update historical data!
	for (let resolution of resolutionInfo.keys()) {
		adjustCandle(assetId, resolution, trade);
		const candle = { ...getLatestCandle(assetId, resolution) };
		queueCandleAction((tx) => updateLatestCandleToDB(assetId, resolution, candle, tx));
	}

	const tradeSnapshot = { ...trade };
	queueTradeAction((tx) => addTradeToDB(tradeSnapshot, tx));

	addTradeResponse(trade);
	return trade;
}

function closeLiquidatedPosition(userId: User["id"], assetId: Asset["id"], exitPrice: number = 0) {
	const user = getUser(userId);
	const position = getPositionOfUser(user, assetId);
	if (!position) return;

	touchUserPortfolioDelta(user);
	if (exitPrice > 0 && position.quantity > 0) {
		const { grossPnl } = calculatePositionRealizedPnl(
			position.side,
			position.quantity,
			position.average_price,
			exitPrice
		);
		position.realized_pnl += grossPnl;
	}
	position.quantity = 0;
	position.updatedAt = new Date(Date.now());

	// deleting active in-memory position while preserving closed record in DB.
	removePositionFromUser(user, assetId);

	const positionSnapshot = { ...position };
	queuePositionAction((tx) => updatePositionInDB(positionSnapshot, tx));
	addPositionResponse({ ...position });
}

function settleMatchedTradeLeg(
	userId: User["id"],
	trade: Trade,
	side: Side,
	leverage: number,
	isMaker: boolean,
	orderId: Order["id"]
) {
	const user = getUser(userId);
	const initialBalance = user.usdc;
	const initialTotalDeposited = user.total_deposit;
	touchUserPortfolioDelta(user, initialBalance, initialTotalDeposited);

	const result = applyTradeLegToUserPortfolio({
		trade,
		user,
		side,
		leverage,
		isMaker,
		orderId,
	});
	if (result.duplicate) return;

	for (const action of result.positionActions) {
		queuePositionAction(action);
	}
	for (const record of result.financialRecords) {
		queueFinancialRecordAction(buildFinancialRecordAction(record, user));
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

export function matchingEngine(order: Order, isLiquidation: Boolean = false): Order | undefined {
	const user = getUser(order.userId);
	let reducibleQty = 0;
	let releasedMargin = 0;

	if (!isLiquidation) {
		const existingPosition = getPositionOfUser(user, order.assetId);
		if (existingPosition && existingPosition.side !== order.side) {
			let openOppositeOrdersQty = 0;
			if (order.type !== Order_Type.MARKET) {
				for (const openOrder of user.orders.values()) {
					if (openOrder.assetId === order.assetId && openOrder.side === order.side) {
						openOppositeOrdersQty += Math.max(0, openOrder.quantity - openOrder.filled_quantity);
					}
				}
			}
			reducibleQty = Math.max(0, existingPosition.quantity - openOppositeOrdersQty);
			const closingQty = Math.min(order.quantity, reducibleQty);
			if (closingQty > QUANTITY_EPSILON) {
				releasedMargin = calculatePositionInitialMargin(
					existingPosition.average_price,
					closingQty,
					existingPosition.leverage
				);
			}
		}
	}

	// this is checking if enough liquidity is present to process the order..else throw an error.
	const marginRequired = calculateMarginAndCheckLiquidity(order, reducibleQty, Boolean(isLiquidation));

	if (!isLiquidation && marginRequired > 0) {
		const accountEquity = calculateAccountEquity(user.usdc, calculateUserPnl(user), user.funding_unpaid);
		const availableMargin = calculateAvailableBalance(accountEquity, user.initialMargin + user.orderMargin);
		if (availableMargin + releasedMargin < marginRequired) {
			throw new AppError(`You doesn't have enough margin for the trade.`, 422);
		}
	}

	const orderbook = getOrderbook(order.assetId);
	const isAsk = order.side === Side.ASK;
	const counterOrders = isAsk ? orderbook.bidOrderbook.orders.keys : orderbook.askOrderbook.orders.keys;
	const orderPrice = order.price || (isAsk ? 0 : Number.MAX_SAFE_INTEGER);

	let remainingQuantity = order.quantity;
	let currentPositionSize = 0;
	let filledQuantity = 0;

	for (const counterOrder of counterOrders) {
		const counterRemaining = counterOrder.quantity - counterOrder.filled_quantity;
		if (counterRemaining <= QUANTITY_EPSILON) continue;

		if (isAsk ? orderPrice > counterOrder.price : orderPrice < counterOrder.price) {
			break;
		}

		const fillQuantity = Math.min(remainingQuantity, counterRemaining);
		const fillPrice = counterOrder.price;
		const buyerId = isAsk ? counterOrder.userId : order.userId;
		const sellerId = isAsk ? order.userId : counterOrder.userId;

		const trade = makeTrade(fillPrice, fillQuantity, order.assetId, buyerId, sellerId);
		decreaseOrder(counterOrder.userId, counterOrder.id, fillQuantity);
		settleMatchedTradeLeg(
			counterOrder.userId,
			trade,
			counterOrder.side,
			counterOrder.leverage,
			true,
			counterOrder.id
		);

		if (!isLiquidation) {
			settleMatchedTradeLeg(user.id, trade, order.side, order.leverage, false, order.id);
		}

		filledQuantity += fillQuantity;
		currentPositionSize += fillQuantity * fillPrice;
		remainingQuantity -= fillQuantity;

		if (remainingQuantity <= QUANTITY_EPSILON) {
			remainingQuantity = 0;
			break;
		}
	}

	const average_filled_price = filledQuantity > 0 ? currentPositionSize / filledQuantity : 0;
	if (isLiquidation) {
		closeLiquidatedPosition(user.id, order.assetId, average_filled_price);
		if (filledQuantity > 0) {
			return createOrder(
				{ ...order, price: orderPrice, quantity: filledQuantity },
				average_filled_price,
				filledQuantity
			);
		}
		return undefined;
	}

	if (filledQuantity > 0 || remainingQuantity > 0) {
		return createOrder({ ...order, price: orderPrice }, average_filled_price, filledQuantity);
	}
	return undefined;
}
