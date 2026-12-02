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

export function formatPnl(value: number | null | undefined): string {
	return formatCurrency(value, { signed: true });
}

export function formatSignedPercent(value: number | null | undefined, decimals = 2): string {
	if (value === null || value === undefined || !Number.isFinite(value)) {
		return "—";
	}
	const sign = value > 0 ? "+" : value < 0 ? "-" : "";
	return `${sign}${Math.abs(value).toFixed(decimals)}%`;
}

export function formatPercent(value: number): string {
	return formatSignedPercent(value);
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
	const decimals = price >= 1 ? 2 : 4;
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

export function formatTimeAgo(date: Date): string {
	const minInMs = 1000 * 60;
	const hourInMs = minInMs * 60;
	const dayInMs = hourInMs * 24;
	const weekInMs = dayInMs * 7;
	const monthInMs = weekInMs * 4;

	const timeDiff = Date.now() - date.getTime();
	if (timeDiff < minInMs) {
		return "Just now";
	} else if (timeDiff < hourInMs) {
		return `${Math.floor(timeDiff / minInMs)} minutes ago`;
	} else if (timeDiff < dayInMs) {
		return `${Math.floor(timeDiff / hourInMs)} hours ago`;
	} else if (timeDiff < weekInMs) {
		return `${Math.floor(timeDiff / dayInMs)} days ago`;
	} else if (timeDiff < monthInMs) {
		return `${Math.floor(timeDiff / weekInMs)} weeks ago`;
	} else {
		return date.toDateString();
	}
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
