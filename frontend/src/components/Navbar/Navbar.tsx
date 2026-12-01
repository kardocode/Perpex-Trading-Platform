import Button from "./Button";
import TransactionButton from "./TransactionButton";
import type { ReactNode } from "react";
import { useDeposit, useWithdraw } from "../../lib/hooks/accountHooks";
import { useStore } from "../../lib/store/store";
import UserMenu from "./UserMenu";
import { useNavigate } from "react-router-dom";
import { useLocation } from "react-router-dom";

function Navbar({ img }: { img: string }) {
	const location = useLocation();

	const authStatus = useStore((state) => state.authenticationStatus);
	const deposit = useDeposit();
	const withdraw = useWithdraw();
	const navigate = useNavigate();

	const unAuthenticatedJSX =
		location.pathname === "/auth" ? (
			<div className="cursor-pointer">
				<Button onClick={() => navigate("/")} color="blue" text={"Home"} />
			</div>
		) : (
			<div className="cursor-pointer">
				<Button onClick={() => navigate("/auth")} color="green" text={"Sign In"} />
			</div>
		);

	const authenticatedJSX = (
		<div className="flex items-center">
			<div>
				<TransactionButton type={"deposit"} callback={deposit} />
			</div>
			<div className="px-3">
				<TransactionButton type={"withdraw"} callback={withdraw} />
			</div>
			<div className="z-100">
				<UserMenu />
			</div>
		</div>
	);

	function renderSessionUI(status: "loading" | "authenticated" | "unauthenticated"): ReactNode {
		switch (status) {
			case "authenticated":
				return authenticatedJSX;
			case "unauthenticated":
				return unAuthenticatedJSX;
			default:
				return null;
		}
	}

	const navLinkClass = (path: string) =>
		`px-2.5 py-1 rounded-md text-sm font-medium transition cursor-pointer ${
			location.pathname === path
				? "bg-background-blue text-text-blue"
				: "text-gray-400 hover:text-white hover:bg-background-3"
		}`;

	return (
		<div className="flex justify-between h-12 items-end px-3 sm:px-5 gap-2">
			<div className="flex items-center gap-4 sm:gap-6">
				<button
					type="button"
					onClick={() => navigate("/")}
					className="flex items-center cursor-pointer"
				>
					<img src={img} className="w-7" alt="CoinBook" />
					<p className="text-white ml-2 text-lg sm:text-xl">CoinBook</p>
				</button>
				<nav aria-label="Primary" className="flex items-center gap-1 sm:gap-2">
					<button type="button" onClick={() => navigate("/")} className={navLinkClass("/")}>
						Trade
					</button>
					<button
						type="button"
						onClick={() => navigate("/portfolio")}
						className={navLinkClass("/portfolio")}
					>
						Portfolio
					</button>
				</nav>
			</div>
			{renderSessionUI(authStatus)}
		</div>
	);
}

export default Navbar;
