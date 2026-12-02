import { useNavigate } from "react-router-dom";
import { usePortfolioData } from "../../lib/hooks/portfolioHooks";
import Loading from "../Loading";
import Button from "../Navbar/Button";
import AccountOverview from "./AccountOverview";
import OpenPositionsTable from "./OpenPositionsTable";
import TradeHistorySection from "./TradeHistorySection";

function Portfolio() {
	const { status, authStatus, authVerified, summary, positions, trades } = usePortfolioData();
	const navigate = useNavigate();

	if (!authVerified || authStatus === "loading" || status === "loading") {
		return (
			<div className="w-full max-w-6xl mx-auto px-2 mb-10">
				<h1 className="text-white text-2xl font-semibold py-4">Portfolio</h1>
				<div className="bg-background-2 rounded-xl py-10">
					<Loading />
				</div>
			</div>
		);
	}

	if (authStatus === "unauthenticated") {
		return (
			<div className="w-full max-w-6xl mx-auto px-2 mb-10">
				<h1 className="text-white text-2xl font-semibold py-4">Portfolio</h1>
				<div className="bg-background-2 w-full min-h-50 rounded-xl flex justify-center items-center">
					<p className="text-gray-400">
						Please{" "}
						<span className="text-blue-500 cursor-pointer" onClick={() => navigate("/auth")}>
							sign in
						</span>{" "}
						first
					</p>
				</div>
			</div>
		);
	}

	if (status === "error" || !summary) {
		return (
			<div className="w-full max-w-6xl mx-auto px-2 mb-10">
				<h1 className="text-white text-2xl font-semibold py-4">Portfolio</h1>
				<div className="bg-background-2 w-full min-h-50 rounded-xl flex flex-col justify-center items-center gap-4">
					<p className="text-gray-400">Something went wrong while loading your portfolio.</p>
					<Button onClick={() => window.location.reload()} color="blue" text="Retry" />
				</div>
			</div>
		);
	}

	return (
		<div className="w-full max-w-6xl mx-auto px-2 mb-10">
			<h1 className="text-white text-2xl font-semibold py-4">Portfolio</h1>
			<AccountOverview summary={summary} />
			<h2 className="text-white text-lg font-semibold mt-6 mb-3">Open Positions</h2>
			<div className="bg-background-2 rounded-xl px-4 py-4 text-gray-400">
				<OpenPositionsTable positions={positions} />
			</div>
			<h2 className="text-white text-lg font-semibold mt-6 mb-3">Trade History</h2>
			<div className="bg-background-2 rounded-xl px-4 py-4 text-gray-400">
				<TradeHistorySection trades={trades} />
			</div>
			<p className="text-gray-500 text-xs mt-6">
				Note: realized PnL, fees and position closing are not tracked on main yet — they will come from the portfolio backend APIs.
			</p>
		</div>
	);
}

export default Portfolio;
