import { useNavigate } from "react-router-dom";
import type { PortfolioTrade } from "../../lib/hooks/portfolioHooks";
import { useUpdateAsset } from "../../lib/hooks/assetHooks";
import { getQuantityPrecisionFromPrice } from "../../lib/utils/misc";
import { formatCurrency, formatTimeAgo } from "./portfolioFormatters";
import "../AccountPanel/AccountPanel.css";

function TradeHistorySection({ trades }: { trades: Array<PortfolioTrade> }) {
	const updateAsset = useUpdateAsset();
	const navigate = useNavigate();

	function openTradeView(trade: PortfolioTrade) {
		updateAsset(trade.assetId);
		navigate("/");
	}

	if (trades.length === 0) {
		return (
			<div className="text-center py-8">
				<p className="text-white font-medium">No trade history yet</p>
				<p className="text-gray-400 text-sm mt-1">Filled orders will appear here.</p>
			</div>
		);
	}

	return (
		<>
			<div className="hidden md:block overflow-x-auto">
				<table className="w-full account-table text-center">
					<thead className="text-sm">
						<tr>
							<th className="text-start">Symbol</th>
							<th>Side</th>
							<th>Execution Price</th>
							<th>Quantity</th>
							<th>Fees</th>
							<th>Realized PnL</th>
							<th>Timestamp</th>
						</tr>
					</thead>
					<tbody className="text-white">
						{trades.map((trade) => (
							<tr key={trade.id} className="border-[rgba(145,123,123,0.08)] border-t-[1px] cursor-default hover:bg-background-3">
								<td onClick={() => openTradeView(trade)} className="cursor-pointer text-start">
									<span
										className="p-2"
										style={{
											borderLeft: trade.side === "Long" ? "3px solid var(--price-green)" : "3px solid var(--price-red)",
										}}
									>
										{trade.symbol}/USDC
									</span>
								</td>
								<td style={trade.side === "Long" ? { color: "var(--price-green)" } : { color: "var(--price-red)" }}>
									{trade.side}
								</td>
								<td>{formatCurrency(trade.executionPrice)}</td>
								<td>{trade.quantity.toFixed(getQuantityPrecisionFromPrice(trade.executionPrice))}</td>
								<td className="text-gray-500">—</td>
								<td className="text-gray-500">—</td>
								<td>{formatTimeAgo(trade.timestamp)}</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
			<div className="md:hidden space-y-3">
				{trades.map((trade) => (
					<div key={trade.id} className="bg-background-3 rounded-xl p-4">
						<div className="flex justify-between items-center">
							<span onClick={() => openTradeView(trade)} className="cursor-pointer text-white font-semibold">
								{trade.symbol}/USDC
							</span>
							<span style={trade.side === "Long" ? { color: "var(--price-green)" } : { color: "var(--price-red)" }}>
								{trade.side}
							</span>
						</div>
						<div className="grid grid-cols-2 gap-x-4 gap-y-2 mt-3 text-sm">
							<p className="text-gray-400">Execution Price</p>
							<p className="text-white text-right">{formatCurrency(trade.executionPrice)}</p>
							<p className="text-gray-400">Quantity</p>
							<p className="text-white text-right">{trade.quantity.toFixed(getQuantityPrecisionFromPrice(trade.executionPrice))}</p>
							<p className="text-gray-400">Fees</p>
							<p className="text-gray-500 text-right">—</p>
							<p className="text-gray-400">Realized PnL</p>
							<p className="text-gray-500 text-right">—</p>
							<p className="text-gray-400">Timestamp</p>
							<p className="text-white text-right">{formatTimeAgo(trade.timestamp)}</p>
						</div>
					</div>
				))}
			</div>
		</>
	);
}

export default TradeHistorySection;
