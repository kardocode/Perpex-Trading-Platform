import { Request, Response, Router } from "express";
import { AppError } from "../../../../shared/error.mjs";
import { closePortfolioPosition } from "../../exchangeController.js";
import {
	getClosedPortfolioPositions,
	getPortfolioPositionById,
	getPortfolioPositions,
	getPortfolioSummary,
	getPortfolioTradeHistory,
} from "../../portfolio.js";
import {
	closePositionBodyValidation,
	portfolioHistoryQueryValidation,
	portfolioPositionIdParamValidation,
	portfolioPositionsQueryValidation,
} from "../../validations/portfolioValidations.js";
import { auth } from "../middlewares/auth.js";
import { asyncHandler } from "../utils.js";

const router = Router();

function getAuthenticatedUserId(req: Request): string {
	const userId = req.user?.id;
	if (!userId) {
		throw new AppError("Unauthorized: Authentication required.", 401);
	}
	return userId;
}

/**
 * GET /api/portfolio
 * Returns the authenticated user's portfolio summary.
 */
router.get(
	"/",
	auth,
	asyncHandler(async (req: Request, res: Response) => {
		const userId = getAuthenticatedUserId(req);
		const summary = await getPortfolioSummary(userId);
		res.status(200).json(summary);
	})
);

/**
 * GET /api/portfolio/positions
 * Returns the authenticated user's open positions (optionally filtered by symbol).
 */
router.get(
	"/positions",
	auth,
	asyncHandler(async (req: Request, res: Response) => {
		const userId = getAuthenticatedUserId(req);
		const { assetId } = portfolioPositionsQueryValidation.parse(req.query);
		const positions = await getPortfolioPositions(userId, assetId);
		res.status(200).json(positions);
	})
);

/**
 * GET /api/portfolio/positions/history
 * Returns the authenticated user's closed position history.
 */
router.get(
	"/positions/history",
	auth,
	asyncHandler(async (req: Request, res: Response) => {
		const userId = getAuthenticatedUserId(req);
		const options = portfolioHistoryQueryValidation.parse(req.query);
		const positions = await getClosedPortfolioPositions(userId, options);
		res.status(200).json(positions);
	})
);

/**
 * GET /api/portfolio/positions/:positionId
 * Returns a specific position owned by the authenticated user.
 */
router.get(
	"/positions/:positionId",
	auth,
	asyncHandler(async (req: Request, res: Response) => {
		const userId = getAuthenticatedUserId(req);
		const { positionId } = portfolioPositionIdParamValidation.parse(req.params);
		const position = await getPortfolioPositionById(userId, positionId);
		res.status(200).json(position);
	})
);

/**
 * POST /api/portfolio/positions/:positionId/close
 * Closes (partially or fully) an open position owned by the authenticated user.
 */
router.post(
	"/positions/:positionId/close",
	auth,
	asyncHandler(async (req: Request, res: Response) => {
		const userId = getAuthenticatedUserId(req);
		const { positionId } = portfolioPositionIdParamValidation.parse(req.params);
		const body = closePositionBodyValidation.parse(req.body ?? {});
		const idempotencyKeyHeader = req.header("idempotency-key")?.trim();
		const idempotencyKey = idempotencyKeyHeader || body.idempotencyKey;
		const order = await closePortfolioPosition(userId, positionId, {
			...body,
			...(idempotencyKey ? { idempotencyKey } : {}),
		});
		res.status(200).json({ message: "success", order });
	})
);

/**
 * GET /api/portfolio/history
 * Returns the authenticated user's executed trade history (optionally filtered/paginated).
 */
router.get(
	"/history",
	auth,
	asyncHandler(async (req: Request, res: Response) => {
		const userId = getAuthenticatedUserId(req);
		const options = portfolioHistoryQueryValidation.parse(req.query);
		const history = await getPortfolioTradeHistory(userId, options);
		res.status(200).json(history);
	})
);

export default router;
