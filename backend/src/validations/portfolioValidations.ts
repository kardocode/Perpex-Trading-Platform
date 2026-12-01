import { z } from "zod";
import { getAssetFromSymbol, isValidAssetId, isValidSymbol } from "../store/assetStore.js";

function resolveSymbol(symbol: string): string | null {
	if (isValidSymbol(symbol)) return symbol;
	const upper = symbol.toUpperCase();
	return isValidSymbol(upper) ? upper : null;
}

const optionalAssetIdFromSymbol = z
	.string()
	.trim()
	.min(1, "symbol cannot be empty.")
	.transform((symbol, ctx) => {
		const resolved = resolveSymbol(symbol);
		if (!resolved) {
			ctx.addIssue({
				code: "custom",
				message: "symbol is not valid.",
			});
			return z.NEVER;
		}
		return getAssetFromSymbol(resolved).id;
	})
	.optional();

/**
 * Validates optional query parameters for GET /api/portfolio/positions.
 */
export const portfolioPositionsQueryValidation = z
	.object({
		symbol: optionalAssetIdFromSymbol,
	})
	.transform((data) => ({
		assetId: data.symbol,
	}));

/**
 * Validates optional query parameters for GET /api/portfolio/history and closed-positions.
 */
export const portfolioHistoryQueryValidation = z
	.object({
		symbol: optionalAssetIdFromSymbol,
		limit: z.coerce
			.number()
			.int("limit must be an integer.")
			.min(1, "limit must be at least 1.")
			.max(200, "limit cannot exceed 200.")
			.optional(),
		offset: z.coerce
			.number()
			.int("offset must be an integer.")
			.min(0, "offset must be non-negative.")
			.optional(),
	})
	.transform((data) => ({
		assetId: data.symbol,
		limit: data.limit,
		offset: data.offset,
	}));

/**
 * Validates POST /api/close-position request payloads.
 */
export const closePositionBodyValidation = z
	.object({
		assetId: z
			.string()
			.trim()
			.min(1, "assetId cannot be empty.")
			.refine((id) => isValidAssetId(id), {
				message: "asset does not exist.",
			})
			.optional(),
		positionId: z.string().trim().min(1, "positionId cannot be empty.").optional(),
		quantity: z.coerce
			.number()
			.finite("Close quantity must be a finite number.")
			.positive("Close quantity must be greater than zero.")
			.optional(),
		idempotencyKey: z.string().trim().min(1).max(128).optional(),
	})
	.superRefine((data, ctx) => {
		if (!data.assetId && !data.positionId) {
			ctx.addIssue({
				code: "custom",
				message: "Either assetId or positionId is required.",
				path: ["assetId"],
			});
		}
	});
