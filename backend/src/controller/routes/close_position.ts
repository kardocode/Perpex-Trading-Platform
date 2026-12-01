import { Request, Response, Router } from "express";
import { closePosition } from "../../exchangeController.js";
import { getPortfolioClosedPositions } from "../../portfolio.js";
import {
	closePositionBodyValidation,
	portfolioHistoryQueryValidation,
} from "../../validations/portfolioValidations.js";
import { auth } from "../middlewares/auth.js";
import { asyncHandler, getAuthenticatedUserId } from "../utils.js";

const router = Router();

/**
 * POST /api/close-position
 * Closes all or part of the authenticated user's open position.
 */
router.post(
	"/",
	auth,
	asyncHandler(async (req: Request, res: Response) => {
		const userId = getAuthenticatedUserId(req);
		const parsed = closePositionBodyValidation.parse(req.body);
		const headerKey = req.get("idempotency-key")?.trim();

		const result = await closePosition(userId, {
			...parsed,
			idempotencyKey: parsed.idempotencyKey ?? (headerKey || undefined),
		});

		res.status(200).json(result);
	})
);

/**
 * GET /api/close-position/history
 * Returns preserved closed position history for the authenticated user.
 */
router.get(
	"/history",
	auth,
	asyncHandler(async (req: Request, res: Response) => {
		const userId = getAuthenticatedUserId(req);
		const options = portfolioHistoryQueryValidation.parse(req.query);
		const history = await getPortfolioClosedPositions(userId, options);
		res.status(200).json(history);
	})
);

export default router;
