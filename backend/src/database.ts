import {
	Asset,
	Financial_Record_Type,
	Order,
	Order_Status,
	Portfolio,
	Position,
	Prisma,
	PrismaClient,
	PrismaPromise,
	Resolution,
	Trade,
	User,
} from "./generated/prisma/client.js";
import { v4 as uuid } from "uuid";
import { Candle, UserWithPositionsAndOpenOrders } from "./types.js";
import { OrderWithRequiredPrice, TradeLite } from "../../shared/types.mjs";
import configData from "../../shared/config.mjs"

const prisma = new PrismaClient();
export default prisma;

export type PrismaTx = Prisma.TransactionClient;
export type PrismaClientOrTx = PrismaClient | PrismaTx;

export type PortfolioSyncInput = {
	userId: User["id"];
	portfolioId?: string | null;
	accountBalance: number;
	availableBalance: number;
	lockedMargin: number;
	maintenanceMargin: number;
	unrealizedPnl: number;
	realizedPnlDelta?: number;
	depositedDelta?: number;
	withdrawnDelta?: number;
	feesPaidDelta?: number;
	fundingPaidDelta?: number;
	initialTotalDeposited?: number;
};

export type FinancialRecordCreateInput = {
	id?: string;
	userId: User["id"];
	portfolioId?: string | null;
	assetId?: Asset["id"] | null;
	orderId?: Order["id"] | null;
	tradeId?: Trade["id"] | null;
	positionId?: Position["id"] | null;
	type: Financial_Record_Type;
	amount: number;
	balance_after: number;
	description?: string | null;
	idempotency_key?: string | null;
	initialTotalDeposited?: number;
	initialAccountBalance?: number;
};

export function appendUserBalanceInDB(userId: User["id"], amount: number, tx: PrismaClientOrTx = prisma) {
	return tx.user.update({
		where: {
			id: userId,
		},
		data: {
			usdc: {
				increment: amount,
			},
		},
	});
}

export function updateUserAfterFunding(user: UserWithPositionsAndOpenOrders, tx: PrismaClientOrTx = prisma){
	return tx.user.update({
		where: {
			id: user.id,
		},
		data: {
			usdc: user.usdc,
			funding_unpaid: user.funding_unpaid
		}
	})
}

export function liquidateUserInDB(userId: User["id"], tx: PrismaClientOrTx = prisma) {
	return tx.user.update({
		where: {
			id: userId,
		},
		data: {
			usdc: 0,
			funding_unpaid: 0,
		},
	});
}

export function addPositionToDB(position: Position, tx: PrismaClientOrTx = prisma) {
	return tx.position.create({
		data: position,
	});
}

export function deletePositionFromDB(position: Position, tx: PrismaClientOrTx = prisma) {
	return tx.position.delete({
		where: {
			id: position.id,
		},
	});
}

export function updatePositionInDB(position: Position, tx: PrismaClientOrTx = prisma) {
	return tx.position.update({
		where: {
			id: position.id,
		},
		data: {
			side: position.side,
			average_price: position.average_price,
			quantity: position.quantity,
			leverage: position.leverage,
			realized_pnl: position.realized_pnl,
			portfolioId: position.portfolioId,
			updatedAt: position.updatedAt,
		},
	});
}

export function getPositionByIdFromDB(positionId: Position["id"], tx: PrismaClientOrTx = prisma) {
	return tx.position.findUnique({
		where: {
			id: positionId,
		},
	});
}

export function getClosedPositionsByUserFromDB(
	userId: User["id"],
	options?: { assetId?: Asset["id"]; limit?: number; offset?: number }
) {
	return prisma.position.findMany({
		where: {
			userId,
			quantity: {
				lte: 0,
			},
			...(options?.assetId ? { assetId: options.assetId } : {}),
		},
		orderBy: {
			updatedAt: "desc",
		},
		take: options?.limit ?? 50,
		skip: options?.offset ?? 0,
	});
}

export function addOrderToDB(order: Order, tx: PrismaClientOrTx = prisma) {
	return tx.order.create({
		data: order,
	});
}

export function updateOrderInDB(order: Order, tx: PrismaClientOrTx = prisma) {
	return tx.order.update({
		where: {
			id: order.id,
		},
		data: order,
	});
}

export function addTradeToDB(trade: Trade, tx: PrismaClientOrTx = prisma) {
	return tx.trade.create({
		data: trade,
	});
}

export async function getOpenOrdersByAssetFromDB(asset: Asset) {
	return (await prisma.order.findMany({
		where: {
			status: {
				in: ["OPEN"],
			},
			asset,
		},
	})) as OrderWithRequiredPrice[];
}

export async function getAllOpenOrdersFromDB() {
	return await prisma.order.findMany({
		where: {
			status: Order_Status.OPEN,
		},
	});
}

export async function getLatestCandleFromDB(assetId: Asset["id"], resolution: Resolution) {
	return (await prisma.historical_Data.findFirst({
		select: {
			timestamp: true,
			open: true,
			high: true,
			low: true,
			close: true,
			volume: true,
		},
		where: {
			assetId,
			resolution,
		},
		orderBy: {
			timestamp: "desc",
		},
	})) as Candle;
}

export function updateLatestCandleToDB(assetId: Asset["id"], resolution: Resolution, candle: Candle, tx: PrismaClientOrTx = prisma) {
	return tx.historical_Data.upsert({
		where: {
			assetId_resolution_timestamp: {
				assetId,
				resolution,
				timestamp: candle.timestamp,
			},
		},
		update: {
			open: candle.open,
			high: candle.high,
			low: candle.low,
			close: candle.close,
			volume: candle.volume,
		},
		create: {
			assetId,
			resolution,
			timestamp: candle.timestamp,
			open: candle.open,
			high: candle.high,
			low: candle.low,
			close: candle.close,
			volume: candle.volume,
		},
	});
}

export function getUsersWithPositionsFromDB() {
	return prisma.user.findMany({
		omit: {
			password: true,
		},
		include: {
			positions: {
				where: {
					quantity: {
						gt: 0,
					},
				},
			},
			portfolio: true,
		},
	});
}

export async function ensurePortfolioInDB(
	user: {
		id: User["id"];
		portfolioId?: string | null;
		usdc: number;
		total_deposit: number;
	},
	tx: PrismaClientOrTx = prisma
): Promise<Portfolio> {
	return tx.portfolio.upsert({
		where: {
			userId: user.id,
		},
		update: {},
		create: {
			id: user.portfolioId ?? uuid(),
			userId: user.id,
			account_balance: user.usdc,
			available_balance: user.usdc,
			total_deposited: user.total_deposit,
		},
	});
}

export async function syncPortfolioInDB(
	input: PortfolioSyncInput,
	tx: PrismaClientOrTx = prisma
): Promise<Portfolio> {
	const realizedPnlDelta = input.realizedPnlDelta ?? 0;
	const depositedDelta = input.depositedDelta ?? 0;
	const withdrawnDelta = input.withdrawnDelta ?? 0;
	const feesPaidDelta = input.feesPaidDelta ?? 0;
	const fundingPaidDelta = input.fundingPaidDelta ?? 0;

	return tx.portfolio.upsert({
		where: {
			userId: input.userId,
		},
		update: {
			account_balance: input.accountBalance,
			available_balance: input.availableBalance,
			locked_margin: input.lockedMargin,
			maintenance_margin: input.maintenanceMargin,
			unrealized_pnl: input.unrealizedPnl,
			...(realizedPnlDelta !== 0 ? { realized_pnl: { increment: realizedPnlDelta } } : {}),
			...(depositedDelta !== 0 ? { total_deposited: { increment: depositedDelta } } : {}),
			...(withdrawnDelta !== 0 ? { total_withdrawn: { increment: withdrawnDelta } } : {}),
			...(feesPaidDelta !== 0 ? { total_fees_paid: { increment: feesPaidDelta } } : {}),
			...(fundingPaidDelta !== 0 ? { total_funding_paid: { increment: fundingPaidDelta } } : {}),
		},
		create: {
			id: input.portfolioId ?? uuid(),
			userId: input.userId,
			account_balance: input.accountBalance,
			available_balance: input.availableBalance,
			locked_margin: input.lockedMargin,
			maintenance_margin: input.maintenanceMargin,
			unrealized_pnl: input.unrealizedPnl,
			realized_pnl: realizedPnlDelta,
			total_deposited: input.initialTotalDeposited ?? depositedDelta,
			total_withdrawn: withdrawnDelta,
			total_fees_paid: feesPaidDelta,
			total_funding_paid: fundingPaidDelta,
		},
	});
}

export function findExistingTradeFinancialRecordInDB(
	params: {
		tradeId: Trade["id"];
		userId: User["id"];
		orderId?: Order["id"] | null;
		type?: Financial_Record_Type;
		idempotency_key?: string | null;
	},
	tx: PrismaClientOrTx = prisma
) {
	if (params.idempotency_key) {
		return tx.financial_Record.findUnique({
			where: {
				idempotency_key: params.idempotency_key,
			},
			select: {
				id: true,
			},
		});
	}

	return tx.financial_Record.findFirst({
		where: {
			tradeId: params.tradeId,
			userId: params.userId,
			...(params.orderId !== undefined ? { orderId: params.orderId } : {}),
			...(params.type !== undefined ? { type: params.type } : {}),
		},
		select: {
			id: true,
		},
	});
}

export async function createFinancialRecordInDB(
	record: FinancialRecordCreateInput,
	tx: PrismaClientOrTx = prisma
) {
	if (record.idempotency_key || record.tradeId) {
		const existing = await findExistingTradeFinancialRecordInDB(
			{
				tradeId: record.tradeId ?? "",
				userId: record.userId,
				orderId: record.orderId ?? null,
				type: record.type,
				idempotency_key: record.idempotency_key ?? null,
			},
			tx
		);
		if (existing) {
			return null;
		}
	}

	let portfolioId = record.portfolioId;
	if (!portfolioId) {
		const portfolio = await ensurePortfolioInDB(
			{
				id: record.userId,
				usdc: record.initialAccountBalance ?? record.balance_after,
				total_deposit: record.initialTotalDeposited ?? 0,
			},
			tx
		);
		portfolioId = portfolio.id;
	}

	return tx.financial_Record.create({
		data: {
			id: record.id ?? uuid(),
			userId: record.userId,
			portfolioId,
			assetId: record.assetId ?? null,
			orderId: record.orderId ?? null,
			tradeId: record.tradeId ?? null,
			positionId: record.positionId ?? null,
			type: record.type,
			amount: record.amount,
			balance_after: record.balance_after,
			description: record.description ?? null,
			idempotency_key: record.idempotency_key ?? null,
		},
	});
}

export function getPortfolioRecordFromDB(userId: User["id"]) {
	return prisma.portfolio.findUnique({
		where: {
			userId,
		},
	});
}

export function getFinancialRecordsByUserFromDB(userId: User["id"]) {
	return prisma.financial_Record.findMany({
		where: {
			userId,
		},
		select: {
			type: true,
			amount: true,
		},
		orderBy: {
			createdAt: "desc",
		},
	});
}

export function getUserPortfolioFromDB(userId: User["id"]) {
	return prisma.user.findUnique({
		where: {
			id: userId,
		},
		omit: {
			password: true,
		},
		include: {
			portfolio: true,
			positions: true,
			orders: {
				where: {
					status: Order_Status.OPEN,
				},
			},
			financial_records: {
				select: {
					type: true,
					amount: true,
				},
			},
		},
	});
}

export function getUserFromUsernameFromDB(username: string) {
	return prisma.user.findUnique({
		where: {
			username,
		},
	});
}

export function createLocalUserToDB(username: User["username"], name: User["name"], hashedPassword: string) {
	return prisma.user.create({
		data: {
			username,
			name,
			password: hashedPassword,
			portfolio: {
				create: {},
			},
		},
		include: {
			portfolio: true,
		},
	});
}

export function createOauthUserToDB(id: User["id"], name: User["name"], img_url: User["img_url"]) {
	return prisma.user.create({
		data: {
			id,
			name,
			img_url,
			portfolio: {
				create: {},
			},
		},
		include: {
			portfolio: true,
		},
	});
}

export function getAssetsFromDB() {
	return prisma.asset.findMany();
}

export async function pushToDatabase(
	databaseActions: Array<(tx: PrismaTx) => Promise<any> | PrismaPromise<any>>
) {
	if (databaseActions.length === 0) return;
	await prisma.$transaction(async (tx) => {
		for (const fn of databaseActions) {
			await fn(tx);
		}
	});
}

export async function depositInDB(userId: User["id"], amount: number, tx: PrismaClientOrTx = prisma) {
	await tx.user.update({
		where: {
			id: userId,
		},
		data: {
			total_deposit: {
				increment: amount,
			},
			usdc: {
				increment: amount,
			},
		},
	});
}

export function addUserToDB(id: User["id"], name: User["name"], img_url: User["img_url"]) {
	return prisma.user.create({
		data: {
			id,
			name,
			img_url,
			portfolio: {
				create: {},
			},
		},
		include: {
			portfolio: true,
		},
	});
}
export async function userExistsInDB(userId: User["id"]): Promise<boolean> {
	const user = await prisma.user.findUnique({
		where: { id: userId },
		select: { id: true },
	});
	return !!user;
}

export async function getHistoricalDataFromDB(assetId: Asset["id"], to: number, resolution: Resolution, countback: number) {
	to *= 1000; // for converting into milliseconds
	const data = await prisma.historical_Data.findMany({
		select: {
			timestamp: true,
			open: true,
			high: true,
			low: true,
			close: true,
			volume: true,
		},
		where: {
			assetId,
			resolution,
			timestamp: {
				lte: new Date(to),
			},
		},
		orderBy: {
			timestamp: "desc",
		},
		take: countback,
	});

	return data.reverse();
}

export function getOrderHistoryFromDB(userId: User["id"]) {
	return prisma.order.findMany({
		select: {
			id: true,
			type: true,
			status: true,
			side: true,
			average_filled_price: true,
			quantity: true,
			filled_quantity: true,
			assetId: true,
			leverage: true,
			createdAt: true,
		},
		where: {
			status: {
				in: ["CANCELLED", "FILLED"],
			},
			userId,
		},
		orderBy: {
			createdAt: 'desc'
		},
		take: configData.order_history_size,
	});
}

export function getTradeHistoryFromDB(assetId: Asset["id"], limit: number): PrismaPromise<Array<TradeLite>> {
	return prisma.trade.findMany({
		select: {
			id: true,
			price: true,
			quantity: true,
			createdAt: true,
		},
		where: {
			assetId,
		},
		orderBy: {
			createdAt: "desc",
		},
		take: limit,
	});
}

export function getUserTradeHistoryFromDB(
	userId: User["id"],
	options?: { assetId?: Asset["id"]; limit?: number; offset?: number }
) {
	return prisma.trade.findMany({
		where: {
			OR: [{ buyerId: userId }, { sellerId: userId }],
			...(options?.assetId ? { assetId: options.assetId } : {}),
		},
		include: {
			asset: {
				select: {
					symbol: true,
				},
			},
			financial_records: {
				where: {
					userId,
					type: Financial_Record_Type.TRADING_FEE,
				},
				select: {
					amount: true,
				},
			},
		},
		orderBy: {
			createdAt: "desc",
		},
		take: options?.limit ?? configData.trade_book_size,
		skip: options?.offset ?? 0,
	});
}
