import { getClosedPositionsFromDB } from "../../../database.js";
import { Request, Response, Router } from "express";
import { asyncHandler } from "../../utils.js";
import { auth } from "../../middlewares/auth.js";

const router = Router();

/**
 * GET /user/closed-positions
 * Returns the authenticated user's closed position history (up to 100 records).
 */
router.get(
	"/",
	auth,
	asyncHandler(async (req: Request, res: Response) => {
		const userId = req.user?.id!;
		const history = await getClosedPositionsFromDB(userId);
		res.status(200).json(history);
	})
);

export default router;
