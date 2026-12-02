import { useNavigate } from "react-router-dom";
import type { PortfolioPosition } from "../../lib/hooks/portfolioHooks";
import { useUpdateAsset } from "../../lib/hooks/assetHooks";
import { getQuantityPrecisionFromPrice } from "../../lib/utils/misc";
import { formatCurrency, formatPercent, formatPnl } from "./portfolioFormatters";
import "../AccountPanel/AccountPanel.css";

function OpenPositionsTable({ positions }: { positions: Array<PortfolioPosition> }) {
	const updateAsset = useUpdateAsset();
	const navigate = useNavigate();

	function openTradeView(position: PortfolioPosition) {
		updateAsset(position.assetId);
		navigate("/");
	}

	if (positions.length === 0) {
		return (
			<div className="text-center py-8">
				<p className="text-white font-medium">No open positions</p>
				<p className="text-gray-400 text-sm mt-1">Open positions will appear here once you place a trade.</p>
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
							<th>Long/Short</th>
							<th>Quantity</th>
							<th>Entry Price</th>
							<th>Mark Price</th>
							<th>Unrealized PnL</th>
							<th>PnL %</th>
							<th>Close</th>
						</tr>
					</thead>
					<tbody className="text-white">
						{positions.map((position) => (
							<tr key={position.id} className="border-[rgba(145,123,123,0.08)] border-t-[1px] cursor-default hover:bg-background-3">
								<td onClick={() => openTradeView(position)} className="cursor-pointer text-start">
									<span
										className="p-2"
										style={{
											borderLeft: position.side === "Long" ? "3px solid var(--price-green)" : "3px solid var(--price-red)",
										}}
									>
										{position.symbol}/USDC
									</span>
								</td>
								<td style={position.side === "Long" ? { color: "var(--price-green)" } : { color: "var(--price-red)" }}>
									{position.side}
								</td>
								<td>{position.quantity.toFixed(getQuantityPrecisionFromPrice(position.entryPrice))}</td>
								<td>{formatCurrency(position.entryPrice)}</td>
								<td>{position.markPrice === null ? "—" : formatCurrency(position.markPrice)}</td>
								<td
									style={
										position.unrealizedPnl === null
											? undefined
											: { color: position.unrealizedPnl >= 0 ? "var(--price-green)" : "var(--price-red)" }
									}
								>
									{position.unrealizedPnl === null ? "—" : formatPnl(position.unrealizedPnl)}
								</td>
								<td>{position.pnlPercentage === null ? "—" : formatPercent(position.pnlPercentage)}</td>
								<td className="text-gray-500" title="Position closing is not available on main yet — it needs the close-position API from the portfolio backend.">
									—
								</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
			<div className="md:hidden space-y-3">
				{positions.map((position) => (
					<div key={position.id} className="bg-background-3 rounded-xl p-4">
						<div className="flex justify-between items-center">
							<span onClick={() => openTradeView(position)} className="cursor-pointer text-white font-semibold">
								{position.symbol}/USDC
							</span>
							<span style={position.side === "Long" ? { color: "var(--price-green)" } : { color: "var(--price-red)" }}>
								{position.side} {position.leverage}x
							</span>
						</div>
						<div className="grid grid-cols-2 gap-x-4 gap-y-2 mt-3 text-sm">
							<p className="text-gray-400">Quantity</p>
							<p className="text-white text-right">{position.quantity.toFixed(getQuantityPrecisionFromPrice(position.entryPrice))}</p>
							<p className="text-gray-400">Entry Price</p>
							<p className="text-white text-right">{formatCurrency(position.entryPrice)}</p>
							<p className="text-gray-400">Mark Price</p>
							<p className="text-white text-right">{position.markPrice === null ? "—" : formatCurrency(position.markPrice)}</p>
							<p className="text-gray-400">Unrealized PnL</p>
							<p
								className="text-right"
								style={
									position.unrealizedPnl === null
										? undefined
										: { color: position.unrealizedPnl >= 0 ? "var(--price-green)" : "var(--price-red)" }
								}
							>
								{position.unrealizedPnl === null ? "—" : formatPnl(position.unrealizedPnl)}
							</p>
							<p className="text-gray-400">PnL %</p>
							<p className="text-white text-right">{position.pnlPercentage === null ? "—" : formatPercent(position.pnlPercentage)}</p>
							<p className="text-gray-400">Close</p>
							<p className="text-gray-500 text-right" title="Position closing is not available on main yet — it needs the close-position API from the portfolio backend.">
								—
							</p>
						</div>
					</div>
				))}
			</div>
		</>
	);
}

export default OpenPositionsTable;
