import { Order, Order_Type, Side } from "./generated/prisma/client.js";
import { calculateMarginWithFee } from "./utils.js";
import { AppError } from "../../shared/error.mjs";
import { getOrderbook } from "./store/orderbookStore.js";
import config from "../../shared/config.mjs";

const makerFee = config.maker_fee;
const takerFee = config.taker_fee;

export function calculateMarginAndCheckLiquidity(order: Order) {
	const orderbook = getOrderbook(order.assetId);

	let margin = 0;
	let remainingQuantity = order.quantity;
	const isAsk = order.side === Side.ASK;
	const orderPrice = order.price || (isAsk ? 0 : Number.MAX_SAFE_INTEGER);
	const restingOrders = isAsk
		? orderbook.bidOrderbook.orders.keys
		: orderbook.askOrderbook.orders.keys;

	for (const restingOrder of restingOrders) {
		const restingRemaining = restingOrder.quantity - restingOrder.filled_quantity;
		if (restingRemaining <= 0) continue;

		const crossesSpread = isAsk ? orderPrice <= restingOrder.price : orderPrice >= restingOrder.price;
		if (!crossesSpread) {
			margin += calculateMarginWithFee(orderPrice, remainingQuantity, order.leverage, makerFee);
			remainingQuantity = 0;
			break;
		}

		if (remainingQuantity <= restingRemaining) {
			margin += calculateMarginWithFee(restingOrder.price, remainingQuantity, order.leverage, takerFee);
			remainingQuantity = 0;
			break;
		}

		margin += calculateMarginWithFee(restingOrder.price, restingRemaining, order.leverage, takerFee);
		remainingQuantity -= restingRemaining;
	}

	if (remainingQuantity) {
		if (order.type === Order_Type.MARKET) {
			throw new AppError("There is not enough liquidity in market.", 422);
		}
		margin += calculateMarginWithFee(orderPrice, remainingQuantity, order.leverage, makerFee);
	}

	return margin;
}
