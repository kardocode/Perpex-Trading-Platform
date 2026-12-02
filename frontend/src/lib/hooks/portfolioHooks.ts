import { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import { v4 as uuid } from "uuid";
import type {
	ClosePositionRequest,
	ClosePositionResponse,
	PortfolioPosition,
	PortfolioSummary,
	PortfolioTradeHistoryItem,
} from "../../../../shared/types.mjs";
import { useStore } from "../store/store";

export type PortfolioDashboardData = {
	summary: PortfolioSummary;
	positions: PortfolioPosition[];
	history: PortfolioTradeHistoryItem[];
	closedPositions: PortfolioPosition[];
};

export function extractApiErrorMessage(err: unknown, fallback = "Something went wrong. Please try again."): string {
	if (axios.isAxiosError(err)) {
		const data = err.response?.data as { message?: string; error?: string } | undefined;
		if (data?.message && typeof data.message === "string") {
			return data.message;
		}
		if (data?.error && typeof data.error === "string") {
			return data.error;
		}
		if (err.response?.status === 401) {
			return "Please sign in to view your portfolio.";
		}
		return err.message || fallback;
	}
	if (err instanceof Error && err.message) {
		return err.message;
	}
	return fallback;
}

export async function fetchPortfolioDashboardData(symbolFilter?: string): Promise<PortfolioDashboardData> {
	const symbolParam = symbolFilter ? { symbol: symbolFilter } : undefined;
	const historyParams = {
		...(symbolFilter ? { symbol: symbolFilter } : {}),
		limit: 100,
	};

	const [summaryRes, positionsRes, historyRes, closedPositionsRes] = await Promise.all([
		axios.get<PortfolioSummary>("/api/portfolio"),
		axios.get<PortfolioPosition[]>("/api/portfolio/positions", { params: symbolParam }),
		axios.get<PortfolioTradeHistoryItem[]>("/api/portfolio/history", { params: historyParams }),
		axios.get<PortfolioPosition[]>("/api/portfolio/positions/history", { params: historyParams }),
	]);

	return {
		summary: summaryRes.data,
		positions: positionsRes.data,
		history: historyRes.data,
		closedPositions: closedPositionsRes.data,
	};
}

export function usePortfolioDashboard(symbolFilter?: string) {
	const authStatus = useStore((state) => state.authenticationStatus);
	const accountMetrics = useStore((state) => state.accountMetrics);
	const fetchAccountMetrics = useStore((state) => state.fetchAccountMetrics);
	const fetchPositions = useStore((state) => state.fetchPositions);
	const fetchOrders = useStore((state) => state.fetchOrders);

	const [summary, setSummary] = useState<PortfolioSummary | null>(null);
	const [positions, setPositions] = useState<PortfolioPosition[]>([]);
	const [history, setHistory] = useState<PortfolioTradeHistoryItem[]>([]);
	const [closedPositions, setClosedPositions] = useState<PortfolioPosition[]>([]);
	const [loading, setLoading] = useState<boolean>(false);
	const [refreshing, setRefreshing] = useState<boolean>(false);
	const [error, setError] = useState<string | null>(null);
	const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

	const hasLoadedRef = useRef(false);
	const lastMetricsSigRef = useRef<string | null>(null);

	const loadPortfolio = useCallback(
		async (options?: { silent?: boolean }) => {
			if (authStatus !== "authenticated") {
				return;
			}

			const silent = options?.silent ?? false;
			if (!silent && !hasLoadedRef.current) {
				setLoading(true);
			} else {
				setRefreshing(true);
			}

			try {
				const data = await fetchPortfolioDashboardData(symbolFilter);
				setSummary(data.summary);
				setPositions(data.positions);
				setHistory(data.history);
				setClosedPositions(data.closedPositions);
				setError(null);
				setLastUpdated(new Date());
				hasLoadedRef.current = true;
			} catch (err) {
				setError(extractApiErrorMessage(err, "Failed to load portfolio data."));
			} finally {
				setLoading(false);
				setRefreshing(false);
			}
		},
		[authStatus, symbolFilter]
	);

	useEffect(() => {
		if (authStatus === "authenticated") {
			loadPortfolio();
		} else if (authStatus === "unauthenticated") {
			hasLoadedRef.current = false;
			setSummary(null);
			setPositions([]);
			setHistory([]);
			setClosedPositions([]);
			setError(null);
			setLoading(false);
			setRefreshing(false);
			setLastUpdated(null);
		}
	}, [authStatus, loadPortfolio]);

	// Keep portfolio metrics synced when Navbar deposits/withdrawals or WS updates arrive
	useEffect(() => {
		if (authStatus !== "authenticated" || !accountMetrics) {
			lastMetricsSigRef.current = null;
			return;
		}
		const sig = `${accountMetrics.usdc}:${accountMetrics.initialMargin}:${accountMetrics.orderMargin}:${accountMetrics.unpaidFunding}`;
		if (lastMetricsSigRef.current === null) {
			lastMetricsSigRef.current = sig;
			return;
		}
		if (lastMetricsSigRef.current !== sig) {
			lastMetricsSigRef.current = sig;
			loadPortfolio({ silent: true });
		}
	}, [authStatus, accountMetrics, loadPortfolio]);

	const closePosition = useCallback(
		async (positionId: string, request?: ClosePositionRequest): Promise<ClosePositionResponse> => {
			const idempotencyKey = request?.idempotencyKey ?? uuid();
			const payload: ClosePositionRequest = {
				...(request ?? {}),
				idempotencyKey,
			};

			const { data } = await axios.post<ClosePositionResponse>(
				`/api/portfolio/positions/${encodeURIComponent(positionId)}/close`,
				payload,
				{
					headers: {
						"Idempotency-Key": idempotencyKey,
					},
				}
			);

			await Promise.allSettled([
				loadPortfolio({ silent: true }),
				fetchAccountMetrics(),
				fetchPositions(),
				fetchOrders(),
			]);

			return data;
		},
		[fetchAccountMetrics, fetchOrders, fetchPositions, loadPortfolio]
	);

	return {
		summary,
		positions,
		history,
		closedPositions,
		loading,
		refreshing,
		error,
		lastUpdated,
		refresh: loadPortfolio,
		closePosition,
	};
}
