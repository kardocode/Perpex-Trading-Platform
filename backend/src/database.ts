import {
	Asset,
	ClosedPosition,
	Financial_Record_Type,
	Order,
	Order_Status,
	Position,
	PrismaClient,
	PrismaPromise,
	Resolution,
	Trade,
	User,
} from "./generated/prisma/client.js";
import { Candle, UserWithPositionsAndOpenOrders } from "./types.js";
import { OrderWithRequiredPrice, TradeLite } from "../../shared/types.mjs";
import configData from "../../shared/config.mjs"

const prisma = new PrismaClient();
export default prisma;

export function appendUserBalanceInDB(userId: User["id"], amount: number) {
	return prisma.user.update({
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

export function updateUserAfterFunding(user: UserWithPositionsAndOpenOrders){
	return prisma.user.update({
		where: {
			id: user.id,
		},
		data: {
			usdc: user.usdc,
			funding_unpaid: user.funding_unpaid
		}
	})
}

export function liquidateUserInDB(userId: User["id"]) {
	return prisma.user.update({
		where: {
			id: userId,
		},
		data: {
			usdc: 0,
			funding_unpaid: 0,
		},
	});
}

export function addPositionToDB(position: Position) {
	const { portfolioId, userId, assetId, ...rest } = position;
	return prisma.position.create({
		data: {
			...rest,
			user: { connect: { id: userId } },
			asset: { connect: { id: assetId } },
			portfolio: portfolioId ? { connect: { id: portfolioId } } : { connect: { userId } },
		},
	});
}

export function addClosedPositionToDB(closedPosition: Omit<ClosedPosition, "portfolioId"> & { portfolioId?: string | null }) {
	const { portfolioId, userId, assetId, ...rest } = closedPosition;
	return prisma.closedPosition.create({
		data: {
			...rest,
			user: { connect: { id: userId } },
			asset: { connect: { id: assetId } },
			portfolio: portfolioId ? { connect: { id: portfolioId } } : { connect: { userId } },
		},
	});
}

export function getClosedPositionsFromDB(
	userId: User["id"],
	options?: { assetId?: Asset["id"]; limit?: number; offset?: number }
) {
	return prisma.closedPosition.findMany({
		where: {
			userId,
			...(options?.assetId ? { assetId: options.assetId } : {}),
		},
		include: {
			asset: {
				select: {
					symbol: true,
				},
			},
		},
		orderBy: {
			closedAt: "desc",
		},
		take: options?.limit ?? configData.order_history_size,
		skip: options?.offset ?? 0,
	});
}

export function deletePositionFromDB(position: Position) {
	return prisma.position.delete({
		where: {
			id: position.id,
		},
	});
}

export function updatePositionInDB(position: Position) {
	return prisma.position.update({
		where: {
			id: position.id,
		},
		data: {
			side: position.side,
			average_price: position.average_price,
			quantity: position.quantity,
			realized_pnl: position.realized_pnl,
			updatedAt: position.updatedAt,
		},
	});
}

export function addOrderToDB(order: Order) {
	return prisma.order.create({
		data: order,
	});
}

export function updateOrderInDB(order: Order) {
	return prisma.order.update({
		where: {
			id: order.id,
		},
		data: order,
	});
}

export function addTradeToDB(trade: Trade) {
	return prisma.trade.create({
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

export function updateLatestCandleToDB(assetId: Asset["id"], resolution: Resolution, candle: Candle) {
	return prisma.historical_Data.upsert({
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
			positions: true,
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
			portfolio: { create: {} },
		},
	});
}

export function createOauthUserToDB(id: User["id"], name: User["name"], img_url: User["img_url"]) {
	return prisma.user.create({
		data: {
			id,
			name,
			img_url,
			portfolio: { create: {} },
		},
	});
}

export function getAssetsFromDB() {
	return prisma.asset.findMany();
}

export async function pushToDatabase(databaseActions: Array<() => PrismaPromise<any>>) {
	if (databaseActions.length === 0) return;
	await prisma.$transaction(databaseActions.map((fn) => fn()));
}

export function depositInDB(userId: User["id"], amount: number) {
	return prisma.user.update({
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

export type PortfolioSyncDeltas = {
	realizedPnlDelta?: number;
	feesDelta?: number;
	depositedDelta?: number;
	withdrawnDelta?: number;
	fundingDelta?: number;
};

export type PendingFinancialRecordInput = {
	userId: User["id"];
	type: Financial_Record_Type;
	amount: number;
	balanceAfter: number;
	assetId?: Asset["id"] | null;
	orderId?: Order["id"] | null;
	tradeId?: Trade["id"] | null;
	positionId?: Position["id"] | null;
	description?: string | null;
};

export function ensurePortfolioInDB(
	user: UserWithPositionsAndOpenOrders,
	deltas?: PortfolioSyncDeltas
) {
	const initialDeposited = Math.max(
		0,
		user.total_deposit - (deltas?.depositedDelta ?? 0) + (deltas?.withdrawnDelta ?? 0)
	);
	return prisma.portfolio.upsert({
		where: {
			userId: user.id,
		},
		create: {
			userId: user.id,
			account_balance: user.usdc,
			available_balance: user.usdc - user.initialMargin - user.orderMargin - user.funding_unpaid,
			locked_margin: user.initialMargin + user.orderMargin,
			maintenance_margin: user.maintenanceMargin,
			total_deposited: initialDeposited,
		},
		update: {},
	});
}

export function syncPortfolioSnapshotInDB(
	user: UserWithPositionsAndOpenOrders,
	snapshot: {
		account_balance: number;
		available_balance: number;
		locked_margin: number;
		maintenance_margin: number;
		unrealized_pnl: number;
	},
	deltas?: PortfolioSyncDeltas
) {
	const realizedPnlDelta = deltas?.realizedPnlDelta ?? 0;
	const feesDelta = deltas?.feesDelta ?? 0;
	const depositedDelta = deltas?.depositedDelta ?? 0;
	const withdrawnDelta = deltas?.withdrawnDelta ?? 0;
	const fundingDelta = deltas?.fundingDelta ?? 0;

	return prisma.portfolio.upsert({
		where: {
			userId: user.id,
		},
		create: {
			userId: user.id,
			account_balance: snapshot.account_balance,
			available_balance: snapshot.available_balance,
			locked_margin: snapshot.locked_margin,
			maintenance_margin: snapshot.maintenance_margin,
			unrealized_pnl: snapshot.unrealized_pnl,
			realized_pnl: realizedPnlDelta,
			total_fees_paid: feesDelta,
			total_deposited: Math.max(user.total_deposit, depositedDelta),
			total_withdrawn: withdrawnDelta,
			total_funding_paid: fundingDelta,
		},
		update: {
			account_balance: snapshot.account_balance,
			available_balance: snapshot.available_balance,
			locked_margin: snapshot.locked_margin,
			maintenance_margin: snapshot.maintenance_margin,
			unrealized_pnl: snapshot.unrealized_pnl,
			...(realizedPnlDelta !== 0 ? { realized_pnl: { increment: realizedPnlDelta } } : {}),
			...(feesDelta !== 0 ? { total_fees_paid: { increment: feesDelta } } : {}),
			...(depositedDelta !== 0 ? { total_deposited: { increment: depositedDelta } } : {}),
			...(withdrawnDelta !== 0 ? { total_withdrawn: { increment: withdrawnDelta } } : {}),
			...(fundingDelta !== 0 ? { total_funding_paid: { increment: fundingDelta } } : {}),
		},
	});
}

export function addFinancialRecordToDB(record: PendingFinancialRecordInput) {
	return prisma.financial_Record.create({
		data: {
			user: { connect: { id: record.userId } },
			portfolio: { connect: { userId: record.userId } },
			type: record.type,
			amount: record.amount,
			balance_after: record.balanceAfter,
			description: record.description ?? null,
			...(record.assetId ? { asset: { connect: { id: record.assetId } } } : {}),
			...(record.orderId ? { order: { connect: { id: record.orderId } } } : {}),
			...(record.tradeId ? { trade: { connect: { id: record.tradeId } } } : {}),
			...(record.positionId ? { position: { connect: { id: record.positionId } } } : {}),
		},
	});
}

export function addUserToDB(id: User["id"], name: User["name"], img_url: User["img_url"]) {
	return prisma.user.create({
		data: {
			id,
			name,
			img_url,
			portfolio: { create: {} },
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
					type: {
						in: [Financial_Record_Type.TRADING_FEE, Financial_Record_Type.REALIZED_PNL],
					},
				},
				select: {
					type: true,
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
