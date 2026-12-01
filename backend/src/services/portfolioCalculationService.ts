import {
	Asset,
	Financial_Record,
	Financial_Record_Type,
	Order,
	Portfolio,
	Position,
	Side,
} from "../generated/prisma/client.js";
import configData from "../../../shared/config.mjs";
import { AppError } from "../../../shared/error.mjs";
import { OrderWithRequiredPrice, PortfolioSummary } from "../../../shared/types.mjs";
import { getMarkPrice } from "../store/priceStore.js";

export type MarkPriceResolver = (assetId: Asset["id"]) => number | null;

export type PositionRealizedPnlResult = {
	grossPnl: number;
	fee: number;
	netPnl: number;
};

export type PositionPnlDetails = {
	notionalValue: number;
	initialMargin: number;
	maintenanceMargin: number;
	markPrice: number | null;
	unrealizedPnl: number | null;
	pnlPercentage: number | null;
	realizedPnl: number;
};

export type AccountMargins = {
	initialMargin: number;
	maintenanceMargin: number;
	orderMargin: number;
	usedMargin: number;
};

export type FinancialRecordsSummary = {
	totalDeposited: number;
	totalWithdrawn: number;
	totalRealizedPnl: number;
	totalFeesPaid: number;
	totalFundingPaid: number;
	netFunding: number;
	netRealizedPnl: number;
	hasPnlImpactRecords: boolean;
};

export type CalculatePortfolioSummaryInput = {
	balance: number;
	totalDeposit: number;
	unpaidFunding: number;
	positions: Iterable<Position>;
	openOrders?: Iterable<Order | OrderWithRequiredPrice>;
	cachedMargins?: Partial<AccountMargins>;
	dbPortfolio?: Portfolio | null;
	financialRecords?: ReadonlyArray<Pick<Financial_Record, "type" | "amount">>;
	fromLiveStore?: boolean;
	resolveMarkPrice?: MarkPriceResolver;
};

function assertValidLeverage(leverage: number): void {
	if (!Number.isFinite(leverage) || leverage <= 0) {
		throw new AppError("Leverage must be greater than zero.", 400);
	}
}

/**
 * Safely resolves the live mark price for an asset from priceStore.
 * Returns null if the price store is uninitialized or missing the asset.
 */
export function tryGetMarkPrice(assetId: Asset["id"]): number | null {
	try {
		const price = getMarkPrice(assetId);
		return Number.isFinite(price) ? price : null;
	} catch {
		return null;
	}
}

/**
 * Computes initial margin required for a position without trading fees:
 * (Price * Quantity) / Leverage
 */
export function calculatePositionInitialMargin(
	price: number,
	quantity: number,
	leverage: number
): number {
	assertValidLeverage(leverage);
	if (price <= 0 || quantity <= 0) return 0;
	return (price * quantity) / leverage;
}

/**
 * Computes maintenance margin required for a position:
 * Price * Quantity * MaintenanceMarginRate
 */
export function calculatePositionMaintenanceMargin(
	price: number,
	quantity: number,
	maintenanceMarginRate: number = configData.maintainence_margin
): number {
	if (price <= 0 || quantity <= 0) return 0;
	return price * quantity * maintenanceMarginRate;
}

/**
 * Computes the trading fee consistent with the platform's leverage & fee rates:
 * ((Price * Quantity) / Leverage) * FeeRate
 */
export function calculateTradingFee(
	price: number,
	quantity: number,
	leverage: number,
	isMaker: boolean
): number {
	assertValidLeverage(leverage);
	if (price <= 0 || quantity <= 0) return 0;
	const feeRate = isMaker ? configData.maker_fee : configData.taker_fee;
	return ((price * quantity) / leverage) * feeRate;
}

/**
 * Computes order margin blocked for an open limit order including fee:
 * ((Price * RemainingQuantity) / Leverage) * (1 + FeeRate)
 */
export function calculateOrderMarginWithFee(
	price: number,
	remainingQuantity: number,
	leverage: number,
	feeRate: number = configData.maker_fee
): number {
	assertValidLeverage(leverage);
	if (price <= 0 || remainingQuantity <= 0) return 0;
	return ((price * remainingQuantity) / leverage) * (1 + feeRate);
}

function normalizeZero(value: number): number {
	return value === 0 ? 0 : value;
}

/**
 * Computes unrealized PnL for a linear perpetual position:
 * - Long (BID):  (Mark Price - Entry Price) * Quantity
 * - Short (ASK): (Entry Price - Mark Price) * Quantity
 */
export function calculatePositionUnrealizedPnl(
	side: Side,
	quantity: number,
	entryPrice: number,
	markPrice: number
): number {
	if (quantity <= 0) return 0;
	const priceDelta = markPrice - entryPrice;
	return normalizeZero(side === Side.BID ? priceDelta * quantity : -priceDelta * quantity);
}

/**
 * Computes realized PnL when reducing, closing, or flipping a position,
 * along with net PnL after accounting for associated trading fees.
 */
export function calculatePositionRealizedPnl(
	side: Side,
	closedQuantity: number,
	entryPrice: number,
	exitPrice: number,
	fee: number = 0
): PositionRealizedPnlResult {
	const grossPnl =
		closedQuantity <= 0
			? 0
			: normalizeZero(
					side === Side.BID
						? (exitPrice - entryPrice) * closedQuantity
						: (entryPrice - exitPrice) * closedQuantity
				);
	return {
		grossPnl,
		fee,
		netPnl: normalizeZero(grossPnl - fee),
	};
}

/**
 * Computes position ROE percentage based on initial margin:
 * (Unrealized PnL / Initial Margin) * 100
 */
export function calculatePositionPnlPercentage(
	unrealizedPnl: number,
	entryPrice: number,
	quantity: number,
	leverage: number
): number {
	const initialMargin = calculatePositionInitialMargin(entryPrice, quantity, leverage);
	if (initialMargin <= 0) return 0;
	return (unrealizedPnl / initialMargin) * 100;
}

/**
 * Computes complete position-level financial metrics (margins, notional, PnL, ROE%).
 */
export function calculatePositionPnlDetails(
	position: Pick<Position, "side" | "quantity" | "average_price" | "leverage" | "realized_pnl">,
	markPrice: number | null
): PositionPnlDetails {
	const notionalValue = position.average_price * position.quantity;
	const initialMargin = calculatePositionInitialMargin(
		position.average_price,
		position.quantity,
		position.leverage
	);
	const maintenanceMargin = calculatePositionMaintenanceMargin(
		position.average_price,
		position.quantity
	);

	if (markPrice === null) {
		return {
			notionalValue,
			initialMargin,
			maintenanceMargin,
			markPrice: null,
			unrealizedPnl: null,
			pnlPercentage: null,
			realizedPnl: position.realized_pnl,
		};
	}

	const unrealizedPnl = calculatePositionUnrealizedPnl(
		position.side,
		position.quantity,
		position.average_price,
		markPrice
	);
	const pnlPercentage = calculatePositionPnlPercentage(
		unrealizedPnl,
		position.average_price,
		position.quantity,
		position.leverage
	);

	return {
		notionalValue,
		initialMargin,
		maintenanceMargin,
		markPrice,
		unrealizedPnl,
		pnlPercentage,
		realizedPnl: position.realized_pnl,
	};
}

/**
 * Sums unrealized PnL across all open positions using the provided mark-price resolver.
 */
export function calculateTotalUnrealizedPnl(
	positions: Iterable<Pick<Position, "assetId" | "side" | "quantity" | "average_price">>,
	resolveMarkPrice: MarkPriceResolver = tryGetMarkPrice
): { unrealizedPnl: number; hasAnyMarkPrice: boolean } {
	let unrealizedPnl = 0;
	let hasAnyMarkPrice = false;

	for (const position of positions) {
		if (position.quantity <= 0) continue;
		const markPrice = resolveMarkPrice(position.assetId);
		if (markPrice === null) continue;

		hasAnyMarkPrice = true;
		unrealizedPnl += calculatePositionUnrealizedPnl(
			position.side,
			position.quantity,
			position.average_price,
			markPrice
		);
	}

	return { unrealizedPnl, hasAnyMarkPrice };
}

/**
 * Calculates initial margin, maintenance margin, order margin, and total used margin
 * from open positions and open limit orders.
 */
export function calculateAccountMargins(
	positions: Iterable<Pick<Position, "average_price" | "quantity" | "leverage">>,
	openOrders: Iterable<Pick<Order, "price" | "quantity" | "filled_quantity" | "leverage">> = []
): AccountMargins {
	let initialMargin = 0;
	let maintenanceMargin = 0;

	for (const position of positions) {
		if (position.quantity <= 0) continue;
		initialMargin += calculatePositionInitialMargin(
			position.average_price,
			position.quantity,
			position.leverage
		);
		maintenanceMargin += calculatePositionMaintenanceMargin(
			position.average_price,
			position.quantity
		);
	}

	let orderMargin = 0;
	for (const order of openOrders) {
		if (order.price === null) continue;
		const remainingQuantity = order.quantity - order.filled_quantity;
		if (remainingQuantity <= 0) continue;
		orderMargin += calculateOrderMarginWithFee(
			order.price,
			remainingQuantity,
			order.leverage,
			configData.maker_fee
		);
	}

	return {
		initialMargin,
		maintenanceMargin,
		orderMargin,
		usedMargin: initialMargin + orderMargin,
	};
}

/**
 * Computes total account equity consistent with matchingEngine & liquidation checks:
 * Account Equity = Account Balance + Unrealized PnL - Unpaid Funding
 */
export function calculateAccountEquity(
	accountBalance: number,
	unrealizedPnl: number,
	unpaidFunding: number = 0
): number {
	return accountBalance + unrealizedPnl - unpaidFunding;
}

/**
 * Computes available balance (free collateral) available for new orders:
 * Available Balance = Account Equity - Used Margin
 */
export function calculateAvailableBalance(accountEquity: number, usedMargin: number): number {
	return accountEquity - usedMargin;
}

/**
 * Aggregates Issue #1 Financial_Record ledger entries into realized PnL, fees, deposits, and funding.
 */
export function summarizeFinancialRecords(
	records: ReadonlyArray<Pick<Financial_Record, "type" | "amount">>
): FinancialRecordsSummary {
	let totalDeposited = 0;
	let totalWithdrawn = 0;
	let totalRealizedPnl = 0;
	let totalFeesPaid = 0;
	let totalFundingPaid = 0;
	let netFunding = 0;
	let hasPnlImpactRecords = false;

	for (const record of records) {
		switch (record.type) {
			case Financial_Record_Type.DEPOSIT:
				totalDeposited += Math.abs(record.amount);
				break;
			case Financial_Record_Type.WITHDRAWAL:
				totalWithdrawn += Math.abs(record.amount);
				break;
			case Financial_Record_Type.REALIZED_PNL:
			case Financial_Record_Type.LIQUIDATION:
				totalRealizedPnl += record.amount;
				hasPnlImpactRecords = true;
				break;
			case Financial_Record_Type.TRADING_FEE:
				totalFeesPaid += Math.abs(record.amount);
				hasPnlImpactRecords = true;
				break;
			case Financial_Record_Type.FUNDING:
				netFunding += record.amount;
				if (record.amount < 0) {
					totalFundingPaid += Math.abs(record.amount);
				}
				hasPnlImpactRecords = true;
				break;
		}
	}

	return {
		totalDeposited,
		totalWithdrawn,
		totalRealizedPnl,
		totalFeesPaid,
		totalFundingPaid,
		netFunding,
		netRealizedPnl: totalRealizedPnl - totalFeesPaid + netFunding,
		hasPnlImpactRecords,
	};
}

/**
 * Computes complete portfolio metrics combining live positions/orders/mark-prices
 * with Issue #1 Portfolio & Financial_Record persistence models.
 */
export function calculatePortfolioSummary(
	input: CalculatePortfolioSummaryInput
): PortfolioSummary {
	const positionsArray = Array.from(input.positions).filter((p) => p.quantity > 0);
	const resolveMarkPrice = input.resolveMarkPrice ?? tryGetMarkPrice;

	const { unrealizedPnl: liveUnrealizedPnl, hasAnyMarkPrice } = calculateTotalUnrealizedPnl(
		positionsArray,
		resolveMarkPrice
	);

	const dbPortfolio = input.dbPortfolio ?? null;
	const unrealizedPnl =
		!hasAnyMarkPrice &&
		dbPortfolio &&
		(positionsArray.length > 0 || dbPortfolio.unrealized_pnl !== 0)
			? dbPortfolio.unrealized_pnl
			: liveUnrealizedPnl;

	const computedMargins = calculateAccountMargins(positionsArray, input.openOrders ?? []);
	const cachedInitialMargin = input.cachedMargins?.initialMargin;
	const cachedOrderMargin = input.cachedMargins?.orderMargin;
	const cachedMaintenanceMargin = input.cachedMargins?.maintenanceMargin;

	const usedMargin = input.fromLiveStore
		? (cachedInitialMargin ?? computedMargins.initialMargin) +
			(cachedOrderMargin ?? computedMargins.orderMargin)
		: computedMargins.usedMargin > 0
			? computedMargins.usedMargin
			: (dbPortfolio?.locked_margin ?? 0);

	const maintenanceMargin = input.fromLiveStore
		? (cachedMaintenanceMargin ?? computedMargins.maintenanceMargin)
		: computedMargins.maintenanceMargin > 0
			? computedMargins.maintenanceMargin
			: (dbPortfolio?.maintenance_margin ?? 0);

	const totalEquity = calculateAccountEquity(input.balance, unrealizedPnl, input.unpaidFunding);
	const availableBalance = calculateAvailableBalance(totalEquity, usedMargin);

	const ledgerSummary =
		input.financialRecords && input.financialRecords.length > 0
			? summarizeFinancialRecords(input.financialRecords)
			: null;

	let realizedPnl: number;
	if (dbPortfolio && dbPortfolio.realized_pnl !== 0) {
		realizedPnl = dbPortfolio.realized_pnl;
	} else if (ledgerSummary?.hasPnlImpactRecords) {
		realizedPnl = ledgerSummary.netRealizedPnl;
	} else if (input.fromLiveStore) {
		realizedPnl = input.balance - input.totalDeposit;
	} else if (dbPortfolio) {
		realizedPnl =
			dbPortfolio.account_balance - (dbPortfolio.total_deposited - dbPortfolio.total_withdrawn);
	} else {
		realizedPnl = input.balance - input.totalDeposit;
	}

	const totalDeposited =
		dbPortfolio && dbPortfolio.total_deposited !== 0
			? dbPortfolio.total_deposited
			: (ledgerSummary?.totalDeposited || input.totalDeposit);
	const totalWithdrawn =
		dbPortfolio && dbPortfolio.total_withdrawn !== 0
			? dbPortfolio.total_withdrawn
			: (ledgerSummary?.totalWithdrawn ?? 0);
	const totalFeesPaid =
		dbPortfolio && dbPortfolio.total_fees_paid !== 0
			? dbPortfolio.total_fees_paid
			: (ledgerSummary?.totalFeesPaid ?? 0);
	const totalFundingPaid =
		dbPortfolio && dbPortfolio.total_funding_paid !== 0
			? dbPortfolio.total_funding_paid
			: (ledgerSummary?.totalFundingPaid ?? 0);

	return {
		balance: input.balance,
		availableBalance,
		usedMargin,
		totalEquity,
		realizedPnl,
		unrealizedPnl,
		unpaidFunding: input.unpaidFunding,
		maintenanceMargin,
		totalDeposited,
		totalWithdrawn,
		totalFeesPaid,
		totalFundingPaid,
	};
}
