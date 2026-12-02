import type { PortfolioSummary } from "../../../../shared/types.mjs";
import { formatCurrency, formatSignedPercent, getPnlTextClass } from "./portfolioFormatters";

type AccountOverviewProps = {
	summary: PortfolioSummary;
};

type MetricCard = {
	label: string;
	value: string;
	subLabel: string;
	valueClassName: string;
	accentClassName: string;
};

export function AccountOverview({ summary }: AccountOverviewProps) {
	const marginUtilization =
		summary.totalEquity > 0 ? Math.min(100, (summary.usedMargin / summary.totalEquity) * 100) : 0;

	const cards: MetricCard[] = [
		{
			label: "Total Equity",
			value: formatCurrency(summary.totalEquity),
			subLabel: `Cash: ${formatCurrency(summary.balance)}`,
			valueClassName: "text-white",
			accentClassName: "border-t-text-blue",
		},
		{
			label: "Available Balance",
			value: formatCurrency(summary.availableBalance),
			subLabel: "Free collateral for trading",
			valueClassName: "text-white",
			accentClassName: "border-t-background-4",
		},
		{
			label: "Used Margin",
			value: formatCurrency(summary.usedMargin),
			subLabel: `${marginUtilization.toFixed(1)}% of equity`,
			valueClassName: "text-amber-300",
			accentClassName: "border-t-amber-500/70",
		},
		{
			label: "Unrealized PnL",
			value: formatCurrency(summary.unrealizedPnl, { signed: true }),
			subLabel: "Open position mark-to-market",
			valueClassName: getPnlTextClass(summary.unrealizedPnl),
			accentClassName: summary.unrealizedPnl >= 0 ? "border-t-price-green" : "border-t-price-red",
		},
		{
			label: "Realized PnL",
			value: formatCurrency(summary.realizedPnl, { signed: true }),
			subLabel: "Closed & reduced trades",
			valueClassName: getPnlTextClass(summary.realizedPnl),
			accentClassName: summary.realizedPnl >= 0 ? "border-t-price-green" : "border-t-price-red",
		},
	];

	const equityBasis = summary.totalDeposited - summary.totalWithdrawn;
	const netReturnPct = equityBasis > 0 ? ((summary.totalEquity - equityBasis) / equityBasis) * 100 : null;

	return (
		<section aria-labelledby="account-overview-heading" className="space-y-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h2 id="account-overview-heading" className="text-base font-semibold text-white">
					Account Overview
				</h2>
				{netReturnPct !== null && (
					<span
						className={`text-xs font-medium px-2.5 py-1 rounded bg-background-2 border border-background-4 ${getPnlTextClass(
							netReturnPct
						)}`}
					>
						All-Time Return: {formatSignedPercent(netReturnPct)}
					</span>
				)}
			</div>

			<div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
				{cards.map((card) => (
					<div
						key={card.label}
						className={`bg-background-2 rounded-lg border border-background-4 border-t-2 ${card.accentClassName} p-4 flex flex-col justify-between gap-1`}
					>
						<span className="text-xs font-medium uppercase tracking-wide text-gray-400">
							{card.label}
						</span>
						<span className={`text-2xl font-semibold tabular-nums ${card.valueClassName}`}>
							{card.value}
						</span>
						<span className="text-xs text-gray-500">{card.subLabel}</span>
					</div>
				))}
			</div>

			<div className="bg-background-2 rounded-lg border border-background-4 px-4 py-3 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs">
				<div>
					<p className="text-gray-400">Maintenance Margin</p>
					<p className="text-gray-200 font-medium tabular-nums mt-0.5">
						{formatCurrency(summary.maintenanceMargin)}
					</p>
				</div>
				<div>
					<p className="text-gray-400">Unpaid Funding</p>
					<p className={`font-medium tabular-nums mt-0.5 ${getPnlTextClass(-summary.unpaidFunding)}`}>
						{formatCurrency(summary.unpaidFunding, { signed: true })}
					</p>
				</div>
				<div>
					<p className="text-gray-400">Total Fees Paid</p>
					<p className="text-gray-200 font-medium tabular-nums mt-0.5">
						{formatCurrency(summary.totalFeesPaid)}
					</p>
				</div>
				<div>
					<p className="text-gray-400">Total Funding Paid</p>
					<p className="text-gray-200 font-medium tabular-nums mt-0.5">
						{formatCurrency(summary.totalFundingPaid, { signed: true })}
					</p>
				</div>
				<div>
					<p className="text-gray-400">Total Deposited</p>
					<p className="text-gray-200 font-medium tabular-nums mt-0.5">
						{formatCurrency(summary.totalDeposited)}
					</p>
				</div>
				<div>
					<p className="text-gray-400">Total Withdrawn</p>
					<p className="text-gray-200 font-medium tabular-nums mt-0.5">
						{formatCurrency(summary.totalWithdrawn)}
					</p>
				</div>
			</div>
		</section>
	);
}

export default AccountOverview;
