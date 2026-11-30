import { closePosition } from "../../exchangeController.js";
import { Request, Response, Router } from "express";
import { auth } from "../middlewares/auth.js";
import { asyncHandler } from "../utils.js";
import { z } from "zod";
import { isValidAssetId } from "../../store/assetStore.js";
import { getUser, getPositionOfUser } from "../../store/userStore.js";

const router = Router();

/**
 * POST /close-position
 * Body: { assetId: string, quantity?: number }
 *
 * Closes all (or part) of the caller's open position for a given asset.
 * Quantity defaults to the full position size when omitted.
 */
router.post(
	"/",
	auth,
	asyncHandler(async (req: Request, res: Response) => {
		const userId = req.user?.id!;

		// Validate request body
		const schema = z
			.object({
				assetId: z.string().refine((id) => isValidAssetId(id), {
					message: "asset does not exist.",
				}),
				quantity: z.coerce.number().positive().optional(),
			})
			.superRefine((data, ctx) => {
				const user = getUser(userId);
				const position = getPositionOfUser(user, data.assetId);

				if (!position) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						message: "No open position found for this asset.",
						path: ["assetId"],
					});
					return;
				}

				const closeQty = data.quantity ?? position.quantity;

				if (closeQty > position.quantity) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						message: `Cannot close more than the current position size (${position.quantity}).`,
						path: ["quantity"],
					});
				}
			});

		const { assetId, quantity } = schema.parse(req.body);

		// If no quantity supplied, default to full position size
		const user = getUser(userId);
		const position = getPositionOfUser(user, assetId)!;
		const closeQty = quantity ?? position.quantity;

		await closePosition(userId, assetId, closeQty);

		res.status(200).json({ message: "Position closed successfully." });
	})
);

/**
 * GET /close-position/history
 * Returns the authenticated user's closed position history.
 */
router.get(
	"/history",
	auth,
	asyncHandler(async (req: Request, res: Response) => {
		const userId = req.user?.id!;
		// Lazy import to avoid circular dep issues at startup
		const { getClosedPositionsFromDB } = await import("../../database.js");
		const history = await getClosedPositionsFromDB(userId);
		res.status(200).json(history);
	})
);

export default router;
