import { useState } from "react";
import type {
	ClosedPositionItem,
	PortfolioTradeHistoryItem,
} from "../../../../shared/types.mjs";
import Switch from "../Switch";
import {
	formatCurrency,
	formatPrice,
	formatQuantity,
	formatTimestamp,
	getPnlTextClass,
} from "./portfolioFormatters";

type TradeHistorySectionProps = {
	history: PortfolioTradeHistoryItem[];
	closedPositions: ClosedPositionItem[];
};

const TAB_CHOICES = ["Trade History", "Closed Positions"];

const CLOSE_TYPE_BADGE_MAP: Record<ClosedPositionItem["closeType"], string> = {
	PARTIAL: "bg-background-blue text-text-blue",
	FULL: "bg-background-3 text-gray-200",
	FLIP: "bg-amber-950/60 text-amber-300",
	LIQUIDATION: "bg-background-red text-price-red",
};

export function TradeHistorySection({
	history,
	closedPositions,
}: TradeHistorySectionProps) {
	const [activeTab, setActiveTab] = useState<string>("Trade History");

	return (
		<section
			aria-labelledby="portfolio-history-heading"
			className="bg-background-2 rounded-lg border border-background-4 overflow-hidden"
		>
			<div className="px-4 py-3 border-b border-background-4 flex flex-wrap items-center justify-between gap-3">
				<div className="flex items-center gap-3">
					<h2 id="portfolio-history-heading" className="text-base font-semibold text-white">
						Execution & Position History
					</h2>
					<Switch
						choiceArray={TAB_CHOICES}
						choice={activeTab}
						setChoice={setActiveTab}
					/>
				</div>
				<span className="text-xs text-gray-400 tabular-nums">
					{activeTab === "Trade History"
						? `${history.length} trade${history.length === 1 ? "" : "s"}`
						: `${closedPositions.length} closed record${closedPositions.length === 1 ? "" : "s"}`}
				</span>
			</div>

			{activeTab === "Trade History" ? (
				<TradeHistoryTable history={history} />
			) : (
				<ClosedPositionsTable closedPositions={closedPositions} />
			)}
		</section>
	);
}

function TradeHistoryTable({ history }: { history: PortfolioTradeHistoryItem[] }) {
	if (history.length === 0) {
		return (
			<div className="py-10 px-4 text-center space-y-2">
				<p className="text-sm text-gray-300 font-medium">No executed trades yet</p>
				<p className="text-xs text-gray-500">
					Filled buy and sell orders will appear here with execution price, fees, and realized PnL.
				</p>
			</div>
		);
	}

	return (
		<>
			<div className="hidden md:block overflow-x-auto">
				<table className="w-full text-sm text-left">
					<thead className="text-xs uppercase text-gray-400 bg-background-1/60 border-b border-background-4">
						<tr>
							<th className="py-3 px-4">Symbol</th>
							<th className="py-3 px-4">Side</th>
							<th className="py-3 px-4 text-right">Execution Price</th>
							<th className="py-3 px-4 text-right">Quantity</th>
							<th className="py-3 px-4 text-right">Fees</th>
							<th className="py-3 px-4 text-right">Realized PnL</th>
							<th className="py-3 px-4 text-right">Timestamp</th>
						</tr>
					</thead>
					<tbody className="divide-y divide-background-4 text-gray-200">
						{history.map((item) => (
							<tr key={item.id} className="hover:bg-background-3/70 transition-colors">
								<td className="py-3 px-4 font-medium text-white whitespace-nowrap">
									{item.symbol}/USDC
								</td>
								<td className="py-3 px-4 whitespace-nowrap">
									<span
										className={`text-xs font-semibold px-2 py-0.5 rounded ${
											item.side === "BUY"
												? "bg-background-green text-text-green"
												: "bg-background-red text-price-red"
										}`}
									>
										{item.side}
									</span>
								</td>
								<td className="py-3 px-4 text-right tabular-nums whitespace-nowrap">
									{formatPrice(item.executionPrice)}
								</td>
								<td className="py-3 px-4 text-right tabular-nums whitespace-nowrap">
									{formatQuantity(item.quantity, item.executionPrice)}
								</td>
								<td className="py-3 px-4 text-right tabular-nums text-gray-300 whitespace-nowrap">
									{formatCurrency(item.fees)}
								</td>
								<td
									className={`py-3 px-4 text-right font-medium tabular-nums whitespace-nowrap ${getPnlTextClass(
										item.realizedPnl
									)}`}
								>
									{item.realizedPnl !== null
										? formatCurrency(item.realizedPnl, { signed: true })
										: "—"}
								</td>
								<td className="py-3 px-4 text-right text-xs text-gray-400 whitespace-nowrap">
									{formatTimestamp(item.timestamp)}
								</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>

			<div className="md:hidden divide-y divide-background-4">
				{history.map((item) => (
					<div key={item.id} className="p-4 space-y-2 text-xs">
						<div className="flex items-center justify-between">
							<div className="flex items-center gap-2">
								<span className="font-semibold text-white">{item.symbol}/USDC</span>
								<span
									className={`font-semibold px-2 py-0.5 rounded ${
										item.side === "BUY"
											? "bg-background-green text-text-green"
											: "bg-background-red text-price-red"
									}`}
								>
									{item.side}
								</span>
							</div>
							<span className="text-gray-400">{formatTimestamp(item.timestamp)}</span>
						</div>
						<div className="grid grid-cols-2 gap-1.5">
							<div>
								<span className="text-gray-400">Price: </span>
								<span className="text-white tabular-nums">{formatPrice(item.executionPrice)}</span>
							</div>
							<div className="text-right">
								<span className="text-gray-400">Qty: </span>
								<span className="text-white tabular-nums">
									{formatQuantity(item.quantity, item.executionPrice)}
								</span>
							</div>
							<div>
								<span className="text-gray-400">Fees: </span>
								<span className="text-gray-300 tabular-nums">{formatCurrency(item.fees)}</span>
							</div>
							<div className="text-right">
								<span className="text-gray-400">Realized PnL: </span>
								<span className={`font-medium tabular-nums ${getPnlTextClass(item.realizedPnl)}`}>
									{item.realizedPnl !== null
										? formatCurrency(item.realizedPnl, { signed: true })
										: "—"}
								</span>
							</div>
						</div>
					</div>
				))}
			</div>
		</>
	);
}

function ClosedPositionsTable({
	closedPositions,
}: {
	closedPositions: ClosedPositionItem[];
}) {
	if (closedPositions.length === 0) {
		return (
			<div className="py-10 px-4 text-center space-y-2">
				<p className="text-sm text-gray-300 font-medium">No closed positions recorded yet</p>
				<p className="text-xs text-gray-500">
					Partial closes, full closes, position flips, and liquidations are archived here automatically.
				</p>
			</div>
		);
	}

	return (
		<>
			<div className="hidden md:block overflow-x-auto">
				<table className="w-full text-sm text-left">
					<thead className="text-xs uppercase text-gray-400 bg-background-1/60 border-b border-background-4">
						<tr>
							<th className="py-3 px-4">Symbol</th>
							<th className="py-3 px-4">Side</th>
							<th className="py-3 px-4">Type</th>
							<th className="py-3 px-4 text-right">Entry Price</th>
							<th className="py-3 px-4 text-right">Exit Price</th>
							<th className="py-3 px-4 text-right">Closed Qty</th>
							<th className="py-3 px-4 text-right">Realized PnL</th>
							<th className="py-3 px-4 text-right">Fees</th>
							<th className="py-3 px-4 text-right">Closed At</th>
						</tr>
					</thead>
					<tbody className="divide-y divide-background-4 text-gray-200">
						{closedPositions.map((cp) => (
							<tr key={cp.id} className="hover:bg-background-3/70 transition-colors">
								<td className="py-3 px-4 font-medium text-white whitespace-nowrap">
									{cp.symbol}/USDC
								</td>
								<td className="py-3 px-4 whitespace-nowrap">
									<span
										className={`text-xs font-semibold px-2 py-0.5 rounded ${
											cp.side === "LONG"
												? "bg-background-green text-text-green"
												: "bg-background-red text-price-red"
										}`}
									>
										{cp.side} {cp.leverage}x
									</span>
								</td>
								<td className="py-3 px-4 whitespace-nowrap">
									<span
										className={`text-xs font-medium px-2 py-0.5 rounded ${
											CLOSE_TYPE_BADGE_MAP[cp.closeType]
										}`}
									>
										{cp.closeType}
									</span>
								</td>
								<td className="py-3 px-4 text-right tabular-nums whitespace-nowrap">
									{formatPrice(cp.entryPrice)}
								</td>
								<td className="py-3 px-4 text-right tabular-nums whitespace-nowrap">
									{formatPrice(cp.exitPrice)}
								</td>
								<td className="py-3 px-4 text-right tabular-nums whitespace-nowrap">
									{formatQuantity(cp.quantity, cp.exitPrice)}
								</td>
								<td
									className={`py-3 px-4 text-right font-medium tabular-nums whitespace-nowrap ${getPnlTextClass(
										cp.realizedPnl
									)}`}
								>
									{formatCurrency(cp.realizedPnl, { signed: true })}
								</td>
								<td className="py-3 px-4 text-right tabular-nums text-gray-300 whitespace-nowrap">
									{formatCurrency(cp.fees)}
								</td>
								<td className="py-3 px-4 text-right text-xs text-gray-400 whitespace-nowrap">
									{formatTimestamp(cp.closedAt)}
								</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>

			<div className="md:hidden divide-y divide-background-4">
				{closedPositions.map((cp) => (
					<div key={cp.id} className="p-4 space-y-2 text-xs">
						<div className="flex items-center justify-between gap-2">
							<div className="flex items-center gap-2">
								<span className="font-semibold text-white">{cp.symbol}/USDC</span>
								<span
									className={`font-semibold px-2 py-0.5 rounded ${
										cp.side === "LONG"
											? "bg-background-green text-text-green"
											: "bg-background-red text-price-red"
									}`}
								>
									{cp.side} {cp.leverage}x
								</span>
								<span className={`px-2 py-0.5 rounded ${CLOSE_TYPE_BADGE_MAP[cp.closeType]}`}>
									{cp.closeType}
								</span>
							</div>
							<span className="text-gray-400">{formatTimestamp(cp.closedAt)}</span>
						</div>
						<div className="grid grid-cols-2 gap-1.5">
							<div>
								<span className="text-gray-400">Entry / Exit: </span>
								<span className="text-white tabular-nums">
									{formatPrice(cp.entryPrice)} / {formatPrice(cp.exitPrice)}
								</span>
							</div>
							<div className="text-right">
								<span className="text-gray-400">Qty: </span>
								<span className="text-white tabular-nums">
									{formatQuantity(cp.quantity, cp.exitPrice)}
								</span>
							</div>
							<div>
								<span className="text-gray-400">Fees: </span>
								<span className="text-gray-300 tabular-nums">{formatCurrency(cp.fees)}</span>
							</div>
							<div className="text-right">
								<span className="text-gray-400">Realized PnL: </span>
								<span className={`font-medium tabular-nums ${getPnlTextClass(cp.realizedPnl)}`}>
									{formatCurrency(cp.realizedPnl, { signed: true })}
								</span>
							</div>
						</div>
					</div>
				))}
			</div>
		</>
	);
}
