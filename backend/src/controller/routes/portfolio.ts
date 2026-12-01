import { Request, Response, Router } from "express";
import {
	getPortfolioClosedPositions,
	getPortfolioPositions,
	getPortfolioSummary,
	getPortfolioTradeHistory,
} from "../../portfolio.js";
import {
	portfolioHistoryQueryValidation,
	portfolioPositionsQueryValidation,
} from "../../validations/portfolioValidations.js";
import { auth } from "../middlewares/auth.js";
import { asyncHandler, getAuthenticatedUserId } from "../utils.js";

const router = Router();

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

/**
 * GET /api/portfolio/closed-positions
 * Returns preserved closed position history for the authenticated user.
 */
router.get(
	"/closed-positions",
	auth,
	asyncHandler(async (req: Request, res: Response) => {
		const userId = getAuthenticatedUserId(req);
		const options = portfolioHistoryQueryValidation.parse(req.query);
		const closedPositions = await getPortfolioClosedPositions(userId, options);
		res.status(200).json(closedPositions);
	})
);

export default router;
