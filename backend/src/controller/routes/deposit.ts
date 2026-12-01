import { Financial_Record_Type } from "../../generated/prisma/client.js";
import { AppError } from "../../../../shared/error.mjs";
import { depositInDB } from "../../database.js";
import {
	databaseActions,
	markUserPortfolioTouched,
	recordFinancialEvent,
	runExchangeOperation,
} from "../../exchangeController.js";
import { calculateAvailableBalance, calculatePortfolioSummary } from "../../services/portfolioCalculationService.js";
import { deposit, getUser } from "../../store/userStore.js";
import { addAccountMetricResponse } from "../../webSocket/utils.js";
import { depositValidation } from "../../validations/miscValidations.js";
import { Request, Response, Router } from "express";
import { auth } from "../middlewares/auth.js";
import { asyncHandler } from "../utils.js";

const router = Router();

router.post(
	"/",
	auth,
	asyncHandler(async (req: Request, res: Response) => {
		let { amount } = depositValidation.parse(req.body);
		const userId = req.user?.id!;

		if (!Number.isFinite(amount) || amount === 0) {
			throw new AppError("Amount must be a non-zero number.", 400);
		}

		await runExchangeOperation(() => {
			const curUser = getUser(userId);

			if (amount < 0) {
				const summary = calculatePortfolioSummary({
					balance: curUser.usdc,
					totalDeposit: curUser.total_deposit,
					unpaidFunding: curUser.funding_unpaid,
					positions: curUser.positions.values(),
					openOrders: curUser.orders.values(),
					cachedMargins: {
						initialMargin: curUser.initialMargin,
						maintenanceMargin: curUser.maintenanceMargin,
						orderMargin: curUser.orderMargin,
					},
					fromLiveStore: true,
				});
				const maxWithdrawable = Math.max(
					0,
					Math.min(
						curUser.usdc,
						calculateAvailableBalance(summary.totalEquity, summary.usedMargin)
					)
				);
				if (Math.abs(amount) > maxWithdrawable) {
					amount = -maxWithdrawable;
				}
			}

			if (amount === 0) {
				throw new AppError("Insufficient available balance for withdrawal.", 422);
			}

			deposit(curUser, amount);
			addAccountMetricResponse(curUser);
			databaseActionsPushDeposit(userId, amount);

			if (amount > 0) {
				markUserPortfolioTouched(userId, { depositedDelta: amount });
				recordFinancialEvent({
					userId,
					type: Financial_Record_Type.DEPOSIT,
					amount,
					balanceAfter: curUser.usdc,
					description: "USDC deposit",
				});
			} else {
				const withdrawn = Math.abs(amount);
				markUserPortfolioTouched(userId, { withdrawnDelta: withdrawn });
				recordFinancialEvent({
					userId,
					type: Financial_Record_Type.WITHDRAWAL,
					amount,
					balanceAfter: curUser.usdc,
					description: "USDC withdrawal",
				});
			}
		});

		res.status(200).send();
	})
);

function databaseActionsPushDeposit(userId: string, amount: number) {
	databaseActions.push(() => depositInDB(userId, amount));
}

export default router;
