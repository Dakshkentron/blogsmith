// Vercel entry: every path is rewritten here (vercel.json); app.ts does login, storage and routing.
import { handle } from "../app";
export default { fetch: handle };
