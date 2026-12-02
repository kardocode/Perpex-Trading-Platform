import { useNavigate } from "react-router-dom";

export default function ServerError() {
	const navigate = useNavigate();

	return (
		<div className="min-h-screen w-full bg-background-1 flex flex-col justify-center items-center px-4 text-center gap-4">
			<h1 className="text-4xl sm:text-5xl font-semibold text-price-red">Server Error</h1>
			<p className="text-sm text-gray-400 max-w-md">
				Something went wrong while connecting to the trading service or market feed. Please try again.
			</p>
			<div className="flex items-center gap-3 pt-2">
				<button
					type="button"
					onClick={() => navigate("/")}
					className="px-4 py-2 rounded-md text-sm font-medium bg-background-blue text-text-blue hover:opacity-90 cursor-pointer"
				>
					Back to Trading
				</button>
				<button
					type="button"
					onClick={() => navigate("/portfolio")}
					className="px-4 py-2 rounded-md text-sm font-medium bg-background-3 text-gray-200 hover:bg-background-4 cursor-pointer"
				>
					Open Portfolio
				</button>
			</div>
		</div>
	);
}
