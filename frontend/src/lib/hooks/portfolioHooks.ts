import { useEffect, useMemo, useRef, useState } from "react";
import type { Asset, Order, Position, Side } from "../../../../backend/src/generated/prisma";
import type { LoadStatus } from "../../../../shared/types.mjs";
import { useInitializeAccountMetrics } from "./accountHooks";
import { useInitializeAllAssets, useAllAssets } from "./assetHooks";
import { useInitializeOrders, useOrderHistory } from "./orderHooks";
import { useInitializePositions, usePositions } from "./positionHooks";
import { useMarkPrices } from "./pricesHooks";
import { useStore } from "../store/store";

export type PortfolioPosition = {
	id: Position["id"];
	assetId: Position["assetId"];
	symbol: string;
	side: "Long" | "Short";
	quantity: number;
	entryPrice: number;
	markPrice: number | null;
	unrealizedPnl: number | null;
	pnlPercentage: number | null;
	leverage: number;
};

export type PortfolioTrade = {
	id: Order["id"];
	assetId: Order["assetId"];
	symbol: string;
	side: "Long" | "Short";
	executionPrice: number;
	quantity: number;
	fees: null;
	realizedPnl: null;
	timestamp: Date;
};

export type PortfolioSummary = {
	totalEquity: number;
	availableBalance: number;
	usedMargin: number;
	unrealizedPnl: number;
	realizedPnl: null;
};

export type PortfolioData = {
	status: LoadStatus;
	authStatus: "loading" | "authenticated" | "unauthenticated";
	authVerified: boolean;
	summary: PortfolioSummary | null;
	positions: Array<PortfolioPosition>;
	trades: Array<PortfolioTrade>;
};

const infinitesimal = 1 / 1e9;

function toLongShort(side: Side): "Long" | "Short" {
	return side === "BID" ? "Long" : "Short";
}

export function usePortfolioData(): PortfolioData {
	// Declared assets first so the assets fetch starts before the positions
	// initialiser, which needs the asset map to subscribe to mark prices.
	const assetsStatus = useInitializeAllAssets();
	const accountMetricsStatus = useInitializeAccountMetrics();
	const positionsStatus = useInitializePositions();
	const ordersStatus = useInitializeOrders();

	const assets = useAllAssets();
	const positions = usePositions();
	const orderHistory = useOrderHistory();
	const markPrices = useMarkPrices();
	const accountMetrics = useStore((state) => state.accountMetrics);
	const authStatus = useStore((state) => state.authenticationStatus);
	const userIdentity = useStore((state) => state.userIdentity);
	const verifyUserAuthenticationRemote = useStore((state) => state.verifyUserAuthenticationRemote);

	// The store starts as "unauthenticated" before any check has run (only
	// Home verifies auth on mount), so verify once here to avoid showing the
	// sign-in prompt to a logged-in user who lands directly on /portfolio.
	// Skip the round-trip when the identity is already known (e.g. after
	// navigating here from the trade view).
	const [authVerified, setAuthVerified] = useState(false);
	const didVerifyRef = useRef(false);
	useEffect(() => {
		if (userIdentity) {
			setAuthVerified(true);
			return;
		}
		if (didVerifyRef.current) return;
		didVerifyRef.current = true;
		let cancelled = false;
		verifyUserAuthenticationRemote().finally(() => {
			if (!cancelled) setAuthVerified(true);
		});
		return () => {
			cancelled = true;
		};
	}, [verifyUserAuthenticationRemote, userIdentity]);

	const enrichedPositions = useMemo<Array<PortfolioPosition>>(() => {
		if (positions.status !== "ready" || assets.status !== "ready" || markPrices.status !== "ready") return [];
		return positions.data
			.filter((position) => position.quantity > infinitesimal)
			.map((position) => {
				const asset: Asset | undefined = assets.data.find((candidate) => candidate.id === position.assetId);
				const markPrice: number | null = markPrices.data.get(position.assetId) ?? null;
				let unrealizedPnl: number | null = null;
				let pnlPercentage: number | null = null;
				if (markPrice !== null) {
					let pnl = (markPrice - position.average_price) * position.quantity;
					if (position.side === "ASK") pnl = -pnl;
					unrealizedPnl = pnl;
					pnlPercentage = (pnl / (position.quantity * position.average_price)) * 100;
				}
				return {
					id: position.id,
					assetId: position.assetId,
					symbol: asset?.symbol ?? "Unknown",
					side: toLongShort(position.side),
					quantity: position.quantity,
					entryPrice: position.average_price,
					markPrice,
					unrealizedPnl,
					pnlPercentage,
					leverage: position.leverage,
				};
			});
	}, [positions, assets, markPrices]);

	const trades = useMemo<Array<PortfolioTrade>>(() => {
		if (orderHistory.status !== "ready" || assets.status !== "ready") return [];
		return orderHistory.data
			.filter((order) => order.status === "FILLED" && order.filled_quantity > infinitesimal)
			.map((order) => {
				const asset: Asset | undefined = assets.data.find((candidate) => candidate.id === order.assetId);
				return {
					id: order.id,
					assetId: order.assetId,
					symbol: asset?.symbol ?? "Unknown",
					side: toLongShort(order.side),
					executionPrice: order.average_filled_price,
					quantity: order.filled_quantity,
					fees: null,
					realizedPnl: null,
					timestamp: order.createdAt,
				};
			})
			.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
	}, [orderHistory, assets]);

	const summary = useMemo<PortfolioSummary | null>(() => {
		if (!accountMetrics) return null;
		// Same formulas as useAccountEquity / useAvailableEquity, but with the
		// unrealised PnL computed here from mark prices keyed by asset id.
		// (usePnl looks mark prices up by position id, so it always reads 0.)
		const unrealizedPnl = enrichedPositions.reduce((total, position) => total + (position.unrealizedPnl ?? 0), 0);
		const totalEquity = accountMetrics.usdc + unrealizedPnl - accountMetrics.unpaidFunding - accountMetrics.initialMargin;
		return {
			totalEquity,
			availableBalance: totalEquity - accountMetrics.orderMargin,
			usedMargin: accountMetrics.initialMargin,
			unrealizedPnl,
			realizedPnl: null,
		};
	}, [accountMetrics, enrichedPositions]);

	let status: LoadStatus = "ready";
	const initStatuses = [assetsStatus, accountMetricsStatus, positionsStatus, ordersStatus];
	if (
		!authVerified ||
		authStatus === "loading" ||
		initStatuses.includes("loading") ||
		positions.status === "loading" ||
		orderHistory.status === "loading" ||
		assets.status === "loading" ||
		markPrices.status === "loading" ||
		!accountMetrics
	) {
		status = "loading";
	} else if (authStatus === "authenticated" && initStatuses.includes("error")) {
		status = "error";
	}

	return {
		status,
		authStatus,
		authVerified,
		summary: status === "ready" ? summary : null,
		positions: status === "ready" ? enrichedPositions : [],
		trades: status === "ready" ? trades : [],
	};
}
