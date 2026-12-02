import { executeOrderCancellation } from "../../exchangeController.js";
import { getCancelOrderValidation } from "../../validations/orderValidation.js";
import { Request, Response, Router } from "express";
import { AppError } from "../../../../shared/error.mjs";
import { auth } from "../middlewares/auth.js";
import { asyncHandler } from "../utils.js";

const router = Router();

router.post(
	"/",
	auth,
	asyncHandler(async (req: Request, res: Response) => {
		const userId = req.user?.id;
		if (!userId) {
			throw new AppError("Unauthorized: Authentication required.", 401);
		}
		const {id: orderId} = getCancelOrderValidation(userId).parse(req.body);
		await executeOrderCancellation(userId, orderId);
		res.status(200).json({ message: "success" });
	})
);

export default router;
