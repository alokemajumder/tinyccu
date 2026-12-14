// Vercel function: https://<project>.vercel.app/api/ccu
import { handle } from "../handler.mjs";

export function GET(request) {
	return handle(request, process.env);
}
