import { z } from "zod";
import { Order_Type } from "../generated/prisma/client.js";
import { getAssetFromSymbol, isValidSymbol } from "../store/assetStore.js";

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
 * Validates optional query parameters for GET /api/portfolio/history.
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
 * Validates positionId route parameter.
 */
export const portfolioPositionIdParamValidation = z.object({
	positionId: z.string().trim().min(1, "positionId is required."),
});

/**
 * Validates optional request body for POST /api/portfolio/positions/:positionId/close.
 */
export const closePositionBodyValidation = z
	.object({
		quantity: z.coerce
			.number()
			.positive("Close quantity must be greater than zero.")
			.finite("Close quantity must be a finite number.")
			.optional(),
		type: z.enum([Order_Type.MARKET, Order_Type.LIMIT]).optional(),
		price: z.coerce
			.number()
			.positive("Price must be greater than zero.")
			.finite("Price must be a finite number.")
			.optional(),
		idempotencyKey: z.string().trim().min(1).max(128).optional(),
	})
	.superRefine((obj, ctx) => {
		if (obj.type === Order_Type.LIMIT && obj.price === undefined) {
			ctx.addIssue({
				code: "custom",
				message: "Price is required for a limit close order.",
				path: ["price"],
			});
		}
	});
