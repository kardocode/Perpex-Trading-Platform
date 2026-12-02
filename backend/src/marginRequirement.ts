import { Order, Order_Type, Side } from "./generated/prisma/client.js";
import { calculateMarginWithFee } from "./utils.js";
import { AppError } from "../../shared/error.mjs";
import { getOrderbook } from "./store/orderbookStore.js";
import config from "../../shared/config.mjs";

const makerFee = config.maker_fee;
const takerFee = config.taker_fee;
const QUANTITY_EPSILON = 1e-12;

/**
 * Checks orderbook liquidity (for market orders) and calculates the incremental
 * initial margin + fee required for an incoming order.
 *
 * When `reducibleQuantity > 0`, the first `reducibleQuantity` units reduce an
 * existing opposite-side position and require zero incremental initial margin;
 * only the excess units beyond `reducibleQuantity` require new margin.
 */
export function calculateMarginAndCheckLiquidity(
	order: Order,
	reducibleQuantity: number = 0,
	ignoreMarketLiquidityError: boolean = false
) {
	const orderbook = getOrderbook(order.assetId);

	let margin = 0;
	let remainingQuantity = order.quantity;
	let remainingReducible = Math.max(0, reducibleQuantity);

	const isAsk = order.side === Side.ASK;
	const orderPrice = order.price || (isAsk ? 0 : Number.MAX_SAFE_INTEGER);
	const counterOrders = isAsk
		? orderbook.bidOrderbook.orders.keys
		: orderbook.askOrderbook.orders.keys;

	const accumulateMargin = (price: number, qty: number, feeRate: number) => {
		if (qty <= QUANTITY_EPSILON) return;
		const absorbedByReduce = Math.min(qty, remainingReducible);
		remainingReducible -= absorbedByReduce;
		const marginableQty = qty - absorbedByReduce;
		if (marginableQty > QUANTITY_EPSILON) {
			margin += calculateMarginWithFee(price, marginableQty, order.leverage, feeRate);
		}
	};

	for (const counterOrder of counterOrders) {
		const counterRemaining = counterOrder.quantity - counterOrder.filled_quantity;
		if (counterRemaining <= QUANTITY_EPSILON) continue;

		const crossesSpread = isAsk
			? orderPrice <= counterOrder.price
			: orderPrice >= counterOrder.price;
		if (!crossesSpread) {
			accumulateMargin(orderPrice, remainingQuantity, makerFee);
			remainingQuantity = 0;
			break;
		}

		if (remainingQuantity <= counterRemaining + QUANTITY_EPSILON) {
			accumulateMargin(counterOrder.price, remainingQuantity, takerFee);
			remainingQuantity = 0;
			break;
		}

		accumulateMargin(counterOrder.price, counterRemaining, takerFee);
		remainingQuantity -= counterRemaining;
	}

	if (remainingQuantity > QUANTITY_EPSILON) {
		if (order.type === Order_Type.MARKET) {
			if (!ignoreMarketLiquidityError) {
				throw new AppError("There is not enough liquidity in market.", 422);
			}
			return margin;
		}

		accumulateMargin(orderPrice, remainingQuantity, makerFee);
	}

	return margin;
}
