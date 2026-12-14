// Netlify function: https://<site>.netlify.app/api/ccu
import { handle } from "../../handler.mjs";

export default (request) => handle(request, process.env);
export const config = { path: "/api/ccu" };
