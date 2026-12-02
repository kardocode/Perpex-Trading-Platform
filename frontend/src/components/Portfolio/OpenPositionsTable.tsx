import type { PortfolioPosition } from "../../../../shared/types.mjs";
import {
	formatCurrency,
	formatPrice,
	formatQuantity,
	formatSignedPercent,
	getPnlTextClass,
} from "./portfolioFormatters";

type OpenPositionsTableProps = {
	positions: PortfolioPosition[];
	closingPositionId?: string | null;
	onSelectAsset: (assetId: string) => void;
	onRequestClose: (position: PortfolioPosition) => void;
	onNavigateTrade: () => void;
};

export function OpenPositionsTable({
	positions,
	closingPositionId = null,
	onSelectAsset,
	onRequestClose,
	onNavigateTrade,
}: OpenPositionsTableProps) {
	return (
		<section
			aria-labelledby="open-positions-heading"
			className="bg-background-2 rounded-lg border border-background-4 overflow-hidden"
		>
			<div className="px-4 py-3 border-b border-background-4 flex flex-wrap items-center justify-between gap-2">
				<div className="flex items-center gap-2">
					<h2 id="open-positions-heading" className="text-base font-semibold text-white">
						Open Positions
					</h2>
					<span className="text-xs px-2 py-0.5 rounded-full bg-background-3 text-gray-300 tabular-nums">
						{positions.length}
					</span>
				</div>
				<span className="text-xs text-gray-400">
					Real-time mark pricing and transactional position closing
				</span>
			</div>

			{positions.length === 0 ? (
				<div className="py-12 px-4 text-center space-y-3">
					<p className="text-sm text-gray-300 font-medium">No open positions</p>
					<p className="text-xs text-gray-500 max-w-md mx-auto">
						Open a Long or Short perpetual position from the trading terminal to monitor your exposure and PnL here.
					</p>
					<button
						type="button"
						onClick={onNavigateTrade}
						className="inline-flex items-center px-4 py-2 rounded-md text-xs font-medium bg-background-blue text-text-blue hover:opacity-90 cursor-pointer"
					>
						Go to Trading Terminal
					</button>
				</div>
			) : (
				<>
					<div className="hidden md:block overflow-x-auto">
						<table className="w-full text-sm text-left">
							<thead className="text-xs uppercase text-gray-400 bg-background-1/60 border-b border-background-4">
								<tr>
									<th className="py-3 px-4">Symbol</th>
									<th className="py-3 px-4">Side</th>
									<th className="py-3 px-4 text-right">Quantity</th>
									<th className="py-3 px-4 text-right">Entry Price</th>
									<th className="py-3 px-4 text-right">Mark Price</th>
									<th className="py-3 px-4 text-right">Unrealized PnL</th>
									<th className="py-3 px-4 text-right">PnL %</th>
									<th className="py-3 px-4 text-right">Action</th>
								</tr>
							</thead>
							<tbody className="divide-y divide-background-4 text-gray-200">
								{positions.map((pos) => {
									const isClosing = closingPositionId === pos.id;
									return (
										<tr key={pos.id} className="hover:bg-background-3/70 transition-colors">
											<td className="py-3 px-4 whitespace-nowrap">
												<button
													type="button"
													onClick={() => onSelectAsset(pos.assetId)}
													className="text-left font-medium text-white hover:text-text-blue cursor-pointer pl-2.5"
													style={{
														borderLeft:
															pos.side === "LONG"
																? "3px solid var(--price-green)"
																: "3px solid var(--price-red)",
													}}
													title="Open in trading terminal"
												>
													{pos.symbol}/USDC
												</button>
											</td>
											<td className="py-3 px-4 whitespace-nowrap">
												<span
													className={`inline-flex items-center gap-1.5 text-xs font-semibold px-2 py-0.5 rounded ${
														pos.side === "LONG"
															? "bg-background-green text-text-green"
															: "bg-background-red text-price-red"
													}`}
												>
													{pos.side}
													<span className="text-gray-300 font-normal">{pos.leverage}x</span>
												</span>
											</td>
											<td className="py-3 px-4 text-right tabular-nums whitespace-nowrap">
												<div>{formatQuantity(pos.quantity, pos.entryPrice)}</div>
												<div className="text-xs text-gray-500">
													Margin: {formatCurrency(pos.initialMargin)}
												</div>
											</td>
											<td className="py-3 px-4 text-right tabular-nums whitespace-nowrap">
												{formatPrice(pos.entryPrice)}
											</td>
											<td className="py-3 px-4 text-right tabular-nums whitespace-nowrap">
												{formatPrice(pos.markPrice)}
											</td>
											<td
												className={`py-3 px-4 text-right font-medium tabular-nums whitespace-nowrap ${getPnlTextClass(
													pos.unrealizedPnl
												)}`}
											>
												{formatCurrency(pos.unrealizedPnl, { signed: true })}
											</td>
											<td
												className={`py-3 px-4 text-right font-medium tabular-nums whitespace-nowrap ${getPnlTextClass(
													pos.pnlPercentage
												)}`}
											>
												{formatSignedPercent(pos.pnlPercentage)}
											</td>
											<td className="py-3 px-4 text-right whitespace-nowrap">
												<button
													type="button"
													disabled={isClosing}
													onClick={() => onRequestClose(pos)}
													className="px-3 py-1.5 rounded text-xs font-medium bg-background-red text-price-red hover:opacity-90 cursor-pointer disabled:opacity-50"
												>
													{isClosing ? "Closing..." : "Close"}
												</button>
											</td>
										</tr>
									);
								})}
							</tbody>
						</table>
					</div>

					<div className="md:hidden divide-y divide-background-4">
						{positions.map((pos) => {
							const isClosing = closingPositionId === pos.id;
							return (
								<div key={pos.id} className="p-4 space-y-3">
									<div className="flex items-center justify-between gap-2">
										<div className="flex items-center gap-2">
											<button
												type="button"
												onClick={() => onSelectAsset(pos.assetId)}
												className="font-semibold text-white hover:text-text-blue cursor-pointer"
											>
												{pos.symbol}/USDC
											</button>
											<span
												className={`text-xs font-semibold px-2 py-0.5 rounded ${
													pos.side === "LONG"
														? "bg-background-green text-text-green"
														: "bg-background-red text-price-red"
												}`}
											>
												{pos.side} {pos.leverage}x
											</span>
										</div>
										<button
											type="button"
											disabled={isClosing}
											onClick={() => onRequestClose(pos)}
											className="px-3 py-1 rounded text-xs font-medium bg-background-red text-price-red cursor-pointer disabled:opacity-50"
										>
											{isClosing ? "Closing..." : "Close"}
										</button>
									</div>

									<div className="grid grid-cols-2 gap-2 text-xs">
										<div>
											<span className="text-gray-400">Quantity: </span>
											<span className="text-white tabular-nums">
												{formatQuantity(pos.quantity, pos.entryPrice)}
											</span>
										</div>
										<div className="text-right">
											<span className="text-gray-400">Unrealized PnL: </span>
											<span className={`font-medium tabular-nums ${getPnlTextClass(pos.unrealizedPnl)}`}>
												{formatCurrency(pos.unrealizedPnl, { signed: true })} (
												{formatSignedPercent(pos.pnlPercentage)})
											</span>
										</div>
										<div>
											<span className="text-gray-400">Entry: </span>
											<span className="text-gray-200 tabular-nums">{formatPrice(pos.entryPrice)}</span>
										</div>
										<div className="text-right">
											<span className="text-gray-400">Mark: </span>
											<span className="text-gray-200 tabular-nums">{formatPrice(pos.markPrice)}</span>
										</div>
									</div>
								</div>
							);
						})}
					</div>
				</>
			)}
		</section>
	);
}

export default OpenPositionsTable;
