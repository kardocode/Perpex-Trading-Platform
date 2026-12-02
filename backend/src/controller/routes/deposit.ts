import { executeDeposit } from "../../exchangeController.js";
import { depositValidation } from "../../validations/miscValidations.js";
import { Request, Response, Router } from "express";
import { AppError } from "../../../../shared/error.mjs";
import { auth } from "../middlewares/auth.js";
import { asyncHandler } from "../utils.js";

const router = Router();

router.post("/", auth, asyncHandler(async (req: Request, res: Response) => {
	const userId = req.user?.id;
	if (!userId) {
		throw new AppError("Unauthorized: Authentication required.", 401);
	}
	const { amount } = depositValidation.parse(req.body);
	await executeDeposit(userId, amount);
	res.status(200).send();
}));

export default router;
