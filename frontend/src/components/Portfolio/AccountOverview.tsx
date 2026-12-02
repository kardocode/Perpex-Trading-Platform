import type { PortfolioSummary } from "../../lib/hooks/portfolioHooks";
import { formatCurrency, formatPnl } from "./portfolioFormatters";

function AccountOverview({ summary }: { summary: PortfolioSummary }) {
	const cards: Array<{ label: string; value: string; pnl: number | null }> = [
		{ label: "Total Equity", value: formatCurrency(summary.totalEquity), pnl: null },
		{ label: "Available Balance", value: formatCurrency(summary.availableBalance), pnl: null },
		{ label: "Used Margin", value: formatCurrency(summary.usedMargin), pnl: null },
		{ label: "Unrealized PnL", value: formatPnl(summary.unrealizedPnl), pnl: summary.unrealizedPnl },
		{ label: "Realized PnL", value: summary.realizedPnl === null ? "—" : formatPnl(summary.realizedPnl), pnl: summary.realizedPnl },
	];

	return (
		<div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
			{cards.map((card) => (
				<div key={card.label} className="bg-background-2 rounded-xl p-4">
					<p className="text-gray-400 text-sm">{card.label}</p>
					<p
						className="text-white text-xl font-semibold mt-1"
						style={
							card.pnl !== null
								? { color: card.pnl >= 0 ? "var(--price-green)" : "var(--price-red)" }
								: undefined
						}
					>
						{card.value}
					</p>
				</div>
			))}
		</div>
	);
}

export default AccountOverview;
