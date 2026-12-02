import { placeOrder } from "../../exchangeController.js";
import { getPlaceOrderValidation } from "../../validations/orderValidation.js";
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
		const order = getPlaceOrderValidation(userId).parse(req.body);

		await placeOrder(order, userId);

		res.status(200).json({ message: "success" });
	})
);

export default router;
