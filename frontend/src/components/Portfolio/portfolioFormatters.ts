export function formatCurrency(value: number): string {
	return `$${value.toFixed(2)}`;
}

export function formatPnl(value: number): string {
	const sign = value >= 0 ? "+" : "-";
	return `${sign}$${Math.abs(value).toFixed(2)}`;
}

export function formatPercent(value: number): string {
	const sign = value >= 0 ? "+" : "";
	return `${sign}${value.toFixed(2)}%`;
}

export function formatTimeAgo(date: Date): string {
	const minInMs = 1000 * 60;
	const hourInMs = minInMs * 60;
	const dayInMs = hourInMs * 60 * 24;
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
