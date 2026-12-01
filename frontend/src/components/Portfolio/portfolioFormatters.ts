import { getQuantityPrecisionFromPrice } from "../../lib/utils/misc";

export function formatCurrency(
	value: number | null | undefined,
	options?: { signed?: boolean; decimals?: number }
): string {
	if (value === null || value === undefined || !Number.isFinite(value)) {
		return "—";
	}

	const decimals = options?.decimals ?? 2;
	const absFormatted = Math.abs(value).toLocaleString("en-US", {
		minimumFractionDigits: decimals,
		maximumFractionDigits: decimals,
	});

	if (value < 0) {
		return `-$${absFormatted}`;
	}
	if (options?.signed && value > 0) {
		return `+$${absFormatted}`;
	}
	return `$${absFormatted}`;
}

export function formatSignedPercent(value: number | null | undefined, decimals = 2): string {
	if (value === null || value === undefined || !Number.isFinite(value)) {
		return "—";
	}
	const sign = value > 0 ? "+" : value < 0 ? "-" : "";
	return `${sign}${Math.abs(value).toFixed(decimals)}%`;
}

export function formatQuantity(quantity: number, referencePrice?: number | null): string {
	if (!Number.isFinite(quantity)) {
		return "—";
	}
	if (referencePrice && Number.isFinite(referencePrice) && referencePrice > 0) {
		const precision = Math.max(0, Math.min(6, getQuantityPrecisionFromPrice(referencePrice)));
		return quantity.toFixed(precision);
	}
	return Number(quantity.toFixed(6)).toString();
}

export function formatPrice(price: number | null | undefined): string {
	if (price === null || price === undefined || !Number.isFinite(price)) {
		return "—";
	}
	const decimals = price >= 1000 ? 2 : price >= 1 ? 2 : 4;
	return `$${price.toLocaleString("en-US", {
		minimumFractionDigits: decimals,
		maximumFractionDigits: decimals,
	})}`;
}

export function formatTimestamp(value: Date | string): string {
	const date = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(date.getTime())) {
		return "—";
	}
	return date.toLocaleString("en-US", {
		month: "short",
		day: "numeric",
		year: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	});
}

export function getPnlTextClass(value: number | null | undefined): string {
	if (value === null || value === undefined || !Number.isFinite(value)) {
		return "text-gray-400";
	}
	if (value > 0) {
		return "text-price-green";
	}
	if (value < 0) {
		return "text-price-red";
	}
	return "text-gray-200";
}
