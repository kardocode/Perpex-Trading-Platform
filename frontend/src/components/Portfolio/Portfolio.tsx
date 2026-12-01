import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { FiArrowLeft, FiRefreshCw } from "react-icons/fi";
import { toast } from "react-toastify";
import type { ClosePositionRequest, PortfolioPosition } from "../../../../shared/types.mjs";
import { useInitializeAccountMetrics } from "../../lib/hooks/accountHooks";
import { useAllAssets, useInitializeAllAssets, useUpdateAsset } from "../../lib/hooks/assetHooks";
import { extractApiErrorMessage, usePortfolioDashboard } from "../../lib/hooks/portfolioHooks";
import { useStore } from "../../lib/store/store";
import Loading from "../Loading";
import Button from "../Navbar/Button";
import { AccountOverview } from "./AccountOverview";
import { ClosePositionModal } from "./ClosePositionModal";
import { OpenPositionsTable } from "./OpenPositionsTable";
import { TradeHistorySection } from "./TradeHistorySection";

function Portfolio() {
	const navigate = useNavigate();
	const authStatus = useStore((state) => state.authenticationStatus);
	const verifyUserAuthenticationRemote = useStore((state) => state.verifyUserAuthenticationRemote);

	const [hasVerifiedAuth, setHasVerifiedAuth] = useState<boolean>(authStatus === "authenticated");
	const [symbolFilter, setSymbolFilter] = useState<string>("");
	const [closingPosition, setClosingPosition] = useState<PortfolioPosition | null>(null);

	useInitializeAllAssets();
	useInitializeAccountMetrics();
	const allAssets = useAllAssets();
	const updateCurrentAsset = useUpdateAsset();

	useEffect(() => {
		let mounted = true;
		verifyUserAuthenticationRemote().finally(() => {
			if (mounted) {
				setHasVerifiedAuth(true);
			}
		});
		return () => {
			mounted = false;
		};
	}, [verifyUserAuthenticationRemote]);

	const {
		summary,
		positions,
		history,
		closedPositions,
		loading,
		refreshing,
		error,
		lastUpdated,
		refresh,
		closePosition,
	} = usePortfolioDashboard(symbolFilter || undefined);

	const handleSelectAsset = (assetId: string) => {
		updateCurrentAsset(assetId);
		navigate("/");
	};

	const handleConfirmClose = async (request: ClosePositionRequest) => {
		try {
			const res = await closePosition(request);
			toast.success(res.message || "Position closed successfully.");
		} catch (err) {
			const message = extractApiErrorMessage(err, "Failed to close position.");
			toast.error(message);
			throw new Error(message);
		}
	};

	if (!hasVerifiedAuth || authStatus === "loading") {
		return (
			<div className="w-full min-h-[60vh] flex flex-col items-center justify-center gap-3 text-gray-400">
				<Loading />
				<p className="text-sm">Verifying session...</p>
			</div>
		);
	}

	if (authStatus === "unauthenticated") {
		return (
			<div className="w-full px-4 py-12">
				<div className="max-w-md mx-auto bg-background-2 border border-background-4 rounded-xl p-6 sm:p-8 text-center space-y-4">
					<h1 className="text-xl font-semibold text-white">Portfolio Dashboard</h1>
					<p className="text-sm text-gray-400">
						Sign in to inspect your account equity, open perpetual positions, and execution history.
					</p>
					<div className="flex items-center justify-center gap-3 pt-2">
						<Button onClick={() => navigate("/auth")} color="green" text="Sign In" />
						<Button onClick={() => navigate("/")} color="blue" text="Markets" />
					</div>
				</div>
			</div>
		);
	}

	if (loading && !summary) {
		return (
			<div className="w-full min-h-[60vh] flex flex-col items-center justify-center gap-3 text-gray-400">
				<Loading />
				<p className="text-sm">Loading portfolio data...</p>
			</div>
		);
	}

	if (error && !summary) {
		return (
			<div className="w-full px-4 py-12">
				<div className="max-w-md mx-auto bg-background-2 border border-price-red/40 rounded-xl p-6 text-center space-y-4">
					<h1 className="text-lg font-semibold text-white">Unable to Load Portfolio</h1>
					<p className="text-sm text-price-red">{error}</p>
					<div className="flex items-center justify-center gap-3">
						<Button onClick={() => refresh()} color="blue" text="Retry" />
						<button
							type="button"
							onClick={() => navigate("/")}
							className="px-4 py-2 rounded-md text-sm bg-background-3 text-gray-200 hover:bg-background-4 cursor-pointer"
						>
							Back to Markets
						</button>
					</div>
				</div>
			</div>
		);
	}

	return (
		<div className="w-full max-w-7xl mx-auto px-3 sm:px-6 py-4 pb-12 space-y-6">
			{/* Top Header & Controls */}
			<header className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-background-4 pb-4">
				<div>
					<div className="flex items-center gap-3">
						<h1 className="text-xl sm:text-2xl font-semibold text-white">Portfolio</h1>
						{lastUpdated && (
							<span className="text-xs text-gray-500 hidden sm:inline">
								Updated {lastUpdated.toLocaleTimeString()}
							</span>
						)}
					</div>
					<p className="text-xs sm:text-sm text-gray-400 mt-0.5">
						Account equity, open perpetual exposure, and closed trade records
					</p>
				</div>

				<div className="flex flex-wrap items-center gap-2 sm:gap-3">
					<select
						aria-label="Filter by market"
						value={symbolFilter}
						onChange={(e) => setSymbolFilter(e.target.value)}
						className="bg-background-2 border border-background-4 text-gray-200 text-xs sm:text-sm rounded-md px-3 py-2 focus:outline-none focus:border-text-blue cursor-pointer"
					>
						<option value="">All Markets</option>
						{allAssets.status === "ready" &&
							allAssets.data.map((asset) => (
								<option key={asset.id} value={asset.symbol}>
									{asset.symbol}/USDC
								</option>
							))}
					</select>

					<button
						type="button"
						onClick={() => refresh({ silent: true })}
						disabled={refreshing}
						className="inline-flex items-center gap-1.5 bg-background-2 border border-background-4 hover:bg-background-3 text-gray-200 text-xs sm:text-sm px-3 py-2 rounded-md cursor-pointer disabled:opacity-50"
					>
						<FiRefreshCw className={refreshing ? "animate-spin" : ""} />
						<span>{refreshing ? "Refreshing" : "Refresh"}</span>
					</button>

					<button
						type="button"
						onClick={() => navigate("/")}
						className="inline-flex items-center gap-1.5 bg-background-blue text-text-blue hover:opacity-90 text-xs sm:text-sm font-medium px-3 py-2 rounded-md cursor-pointer"
					>
						<FiArrowLeft />
						<span>Trade</span>
					</button>
				</div>
			</header>

			{error && summary && (
				<div className="bg-background-red/50 border border-price-red/40 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-sm">
					<span className="text-price-red">{error}</span>
					<button
						type="button"
						onClick={() => refresh({ silent: true })}
						className="px-3 py-1 rounded text-xs font-medium bg-background-2 text-white hover:bg-background-3 cursor-pointer"
					>
						Retry
					</button>
				</div>
			)}

			{summary && <AccountOverview summary={summary} />}

			<OpenPositionsTable
				positions={positions}
				onSelectAsset={handleSelectAsset}
				onRequestClose={(pos) => setClosingPosition(pos)}
				onNavigateTrade={() => navigate("/")}
			/>

			<TradeHistorySection history={history} closedPositions={closedPositions} />

			<ClosePositionModal
				position={closingPosition}
				onCloseModal={() => setClosingPosition(null)}
				onConfirmClose={handleConfirmClose}
			/>
		</div>
	);
}

export default Portfolio;
