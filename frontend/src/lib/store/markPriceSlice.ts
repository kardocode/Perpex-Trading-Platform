import axios from "axios";
import type { StateCreator } from "zustand";
import type { Asset } from "../../../../backend/src/generated/prisma";
import type { PositionDiffResponse } from "../../../../shared/types.mjs";
import type { MarkPriceSlice, Store } from "./types";

const markPriceConnections = new Map<Asset["id"], { ws: WebSocket; subscriptionCount: number }>();

async function fetchAssetMarkPriceWithFallback(symbol: string): Promise<number | null> {
	try {
		const response = await axios.get("https://fapi.binance.com/fapi/v1/premiumIndex", {
			params: { symbol: symbol + "USDC" },
			timeout: 5000,
		});
		const parsed = parseFloat(response.data.markPrice);
		if (Number.isFinite(parsed) && parsed > 0) {
			return parsed;
		}
	} catch {
		// Fall back to backend cached mark price if Binance REST is unreachable or rate-limited
	}

	try {
		const backendRes = await axios.get<number>("/api/asset/mark-price", {
			params: { symbol },
		});
		const parsed = Number(backendRes.data);
		if (Number.isFinite(parsed) && parsed > 0) {
			return parsed;
		}
	} catch {
		// Return null gracefully so position table renders without redirecting to /server-error
	}

	return null;
}

export const createMarkPriceSlice: StateCreator<Store, [], [], MarkPriceSlice> = (set, get) => ({
	markPrices: null,
	updateMarkPrice: (asset: Asset, price: number) => {
		set((state) => {
			const newPrices = new Map(state.markPrices);
			newPrices.set(asset.id, price);
			return { markPrices: newPrices };
		});
	},
	removeMarkPrice: (asset: Asset) => {
		set((state) => {
			const newPrices = new Map(state.markPrices);
			newPrices.delete(asset.id);
			return { markPrices: newPrices };
		});
	},
	initializePositionMarkPrices: async () => {
		const positions = get().positions;
		const assetMap = get().assetMap;

		if (!positions || positions.length === 0 || !assetMap) {
			return;
		}

		const markPricesEntries = await Promise.all(
			positions.map(async (position) => {
				const asset = assetMap.get(position.assetId);
				if (!asset) {
					return null;
				}
				const price = await fetchAssetMarkPriceWithFallback(asset.symbol);
				return price !== null ? ([asset.id, price] as [string, number]) : null;
			})
		);

		set((state) => {
			const nextPrices = new Map(state.markPrices);
			for (const entry of markPricesEntries) {
				if (entry) {
					nextPrices.set(entry[0], entry[1]);
				}
			}
			return { markPrices: nextPrices };
		});

		positions.forEach((position) => {
			const asset = assetMap.get(position.assetId);
			if (asset) {
				get().subscribeToMarkPrice(asset);
			}
		});
	},
	subscribeToMarkPrice(asset: Asset) {
		const assetId = asset.id;
		const connectionData = markPriceConnections.get(assetId);
		if (connectionData) {
			connectionData.subscriptionCount++;
			return;
		}

		// fetching initial mark price (with backend fallback if Binance REST fails)
		fetchAssetMarkPriceWithFallback(asset.symbol).then((price) => {
			if (price !== null) {
				get().updateMarkPrice(asset, price);
			}
		});

		const symbol = asset.symbol.toLowerCase() + "usdc";
		let retries = 0;

		const connect = () => {
			// Binance routes USD-M market streams by path: markPrice belongs
			// to /market. The legacy unrouted /ws path only delivers /public
			// data and silently sends nothing for @markPrice — see issue #15.
			const ws = new WebSocket(`wss://fstream.binance.com/market/ws/${symbol}@markPrice`);
			ws.onmessage = (event) => {
				const data = JSON.parse(event.data);
				const markPrice = parseFloat(data.p); // `p` = mark price
				get().updateMarkPrice(asset, markPrice);
			};

			ws.onopen = () => {
				markPriceConnections.set(assetId, { ws, subscriptionCount: 1 });
				retries = 0;
			};

			ws.onclose = (event) => {
				const { code } = event;
				if (code === 1006) {
					if (retries < 5) {
						const timeout = 1000 * Math.pow(2, retries);
						retries++;
						setTimeout(() => connect(), timeout);
					} else {
						console.error(`Max retries reached for ${symbol}`);
					}
				}
			};
		};
		connect();
	},

	unsubscribeToMarkPrice(asset: Asset) {
		const assetId = asset.id;
		const connectionData = markPriceConnections.get(assetId);
		if (connectionData) {
			const { ws } = connectionData;
			let { subscriptionCount } = connectionData;
			if (subscriptionCount === 1) {
				ws.close();
				get().removeMarkPrice(asset);
				markPriceConnections.delete(assetId);
			} else {
				subscriptionCount--;
				markPriceConnections.set(assetId, { ws, subscriptionCount });
			}
		}
	},

	syncMarkPriceConnectionsWithPositionUpdates(updates: Array<PositionDiffResponse>) {
		for (const update of updates) {
			const asset = get().getAsset(update.assetId);
			if (!asset) continue;

			if (update.quantity === 0) {
				get().unsubscribeToMarkPrice(asset);
			} else {
				if (!get().markPrices?.has(asset.id)) {
					get().subscribeToMarkPrice(asset);
				}
			}
		}
	},
});
