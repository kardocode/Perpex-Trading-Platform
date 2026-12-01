import { useEffect, useState } from "react";
import type { ClosePositionRequest, PortfolioPosition } from "../../../../shared/types.mjs";
import {
	formatCurrency,
	formatPrice,
	formatQuantity,
	getPnlTextClass,
} from "./portfolioFormatters";

type ClosePositionModalProps = {
	position: PortfolioPosition | null;
	onCloseModal: () => void;
	onConfirmClose: (request: ClosePositionRequest) => Promise<void>;
};

const PERCENT_PRESETS = [25, 50, 75, 100] as const;

export function ClosePositionModal({
	position,
	onCloseModal,
	onConfirmClose,
}: ClosePositionModalProps) {
	const [quantityInput, setQuantityInput] = useState<string>("");
	const [selectedPercent, setSelectedPercent] = useState<number>(100);
	const [submitting, setSubmitting] = useState(false);
	const [validationError, setValidationError] = useState<string | null>(null);

	useEffect(() => {
		if (position) {
			setSelectedPercent(100);
			setQuantityInput(String(position.quantity));
			setValidationError(null);
			setSubmitting(false);
		}
	}, [position]);

	if (!position) {
		return null;
	}

	const parsedQty = Number(quantityInput);
	const isFullClose =
		selectedPercent === 100 ||
		(Number.isFinite(parsedQty) && Math.abs(parsedQty - position.quantity) <= 1e-9);

	const estimatedPnl =
		position.markPrice !== null && Number.isFinite(parsedQty) && parsedQty > 0
			? (position.side === "LONG"
					? position.markPrice - position.entryPrice
					: position.entryPrice - position.markPrice) * Math.min(parsedQty, position.quantity)
			: null;

	const handleSelectPercent = (percent: number) => {
		setSelectedPercent(percent);
		setValidationError(null);
		if (percent === 100) {
			setQuantityInput(String(position.quantity));
		} else {
			const partialQty = Number(((position.quantity * percent) / 100).toFixed(6));
			setQuantityInput(String(partialQty));
		}
	};

	const handleQuantityChange = (val: string) => {
		setQuantityInput(val);
		setSelectedPercent(0);
		setValidationError(null);
	};

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (submitting) return;

		if (!Number.isFinite(parsedQty) || parsedQty <= 0) {
			setValidationError("Enter a valid close quantity greater than 0.");
			return;
		}
		if (parsedQty - position.quantity > 1e-9) {
			setValidationError(
				`Cannot close more than your open quantity (${formatQuantity(position.quantity, position.entryPrice)}).`
			);
			return;
		}

		setSubmitting(true);
		setValidationError(null);
		try {
			await onConfirmClose({
				positionId: position.id,
				assetId: position.assetId,
				...(isFullClose ? {} : { quantity: parsedQty }),
			});
			onCloseModal();
		} catch (err) {
			setValidationError(err instanceof Error ? err.message : "Failed to close position.");
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<div
			className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
			role="dialog"
			aria-modal="true"
			aria-labelledby="close-position-title"
		>
			<div className="bg-background-2 border border-background-4 rounded-xl shadow-xl max-w-md w-full p-5 text-white space-y-4">
				<div className="flex items-start justify-between gap-3 border-b border-background-4 pb-3">
					<div>
						<div className="flex items-center gap-2">
							<h3 id="close-position-title" className="text-lg font-semibold">
								Close {position.symbol}/USDC
							</h3>
							<span
								className={`text-xs font-semibold px-2 py-0.5 rounded ${
									position.side === "LONG"
										? "bg-background-green text-text-green"
										: "bg-background-red text-price-red"
								}`}
							>
								{position.side} {position.leverage}x
							</span>
						</div>
						<p className="text-xs text-gray-400 mt-1">
							Submit a market close order (full or partial).
						</p>
					</div>
					<button
						type="button"
						onClick={onCloseModal}
						disabled={submitting}
						className="text-gray-400 hover:text-white text-sm px-2 py-1 rounded hover:bg-background-3 cursor-pointer"
					>
						✕
					</button>
				</div>

				<div className="bg-background-1 rounded-lg border border-background-4 p-3 grid grid-cols-2 gap-3 text-xs">
					<div>
						<p className="text-gray-400">Open Quantity</p>
						<p className="text-white font-medium tabular-nums mt-0.5">
							{formatQuantity(position.quantity, position.entryPrice)} {position.symbol}
						</p>
					</div>
					<div>
						<p className="text-gray-400">Entry / Mark Price</p>
						<p className="text-white font-medium tabular-nums mt-0.5">
							{formatPrice(position.entryPrice)} / {formatPrice(position.markPrice)}
						</p>
					</div>
				</div>

				<form onSubmit={handleSubmit} className="space-y-4">
					<div className="space-y-2">
						<div className="flex items-center justify-between text-xs">
							<label htmlFor="close-quantity-input" className="text-gray-300 font-medium">
								Quantity to Close ({position.symbol})
							</label>
							<span className="text-gray-400">
								Max: {formatQuantity(position.quantity, position.entryPrice)}
							</span>
						</div>

						<input
							id="close-quantity-input"
							type="number"
							step="any"
							min="0"
							max={position.quantity}
							value={quantityInput}
							onChange={(e) => handleQuantityChange(e.target.value)}
							disabled={submitting}
							className="w-full rounded-lg bg-background-1 border border-background-4 px-3 py-2 text-sm text-white focus:outline-none focus:border-text-blue tabular-nums"
							placeholder="Enter quantity"
						/>

						<div className="grid grid-cols-4 gap-2">
							{PERCENT_PRESETS.map((pct) => (
								<button
									key={pct}
									type="button"
									disabled={submitting}
									onClick={() => handleSelectPercent(pct)}
									className={`py-1.5 rounded text-xs font-medium transition cursor-pointer ${
										selectedPercent === pct
											? "bg-background-blue text-text-blue border border-text-blue/50"
											: "bg-background-3 text-gray-300 hover:bg-background-4"
									}`}
								>
									{pct === 100 ? "100% Full" : `${pct}%`}
								</button>
							))}
						</div>
					</div>

					<div className="bg-background-1 rounded-lg border border-background-4 px-3 py-2.5 flex items-center justify-between text-xs">
						<span className="text-gray-400">Est. Realized PnL (before fees)</span>
						<span className={`font-semibold tabular-nums ${getPnlTextClass(estimatedPnl)}`}>
							{formatCurrency(estimatedPnl, { signed: true })}
						</span>
					</div>

					{validationError && (
						<p className="text-xs text-price-red bg-background-red/60 border border-price-red/40 rounded-md px-3 py-2">
							{validationError}
						</p>
					)}

					<div className="flex items-center justify-end gap-2 pt-1">
						<button
							type="button"
							onClick={onCloseModal}
							disabled={submitting}
							className="px-4 py-2 rounded-md text-sm bg-background-3 text-gray-200 hover:bg-background-4 cursor-pointer disabled:opacity-50"
						>
							Cancel
						</button>
						<button
							type="submit"
							disabled={submitting}
							className="px-4 py-2 rounded-md text-sm font-medium bg-background-red text-price-red hover:opacity-90 cursor-pointer disabled:opacity-50"
						>
							{submitting
								? "Closing..."
								: isFullClose
									? "Confirm Full Close"
									: "Confirm Partial Close"}
						</button>
					</div>
				</form>
			</div>
		</div>
	);
}
