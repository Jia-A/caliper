import { handle } from "caliper-timings/fetch";
import { options } from "../../../../lib/caliper.js";
export const dynamic = "force-dynamic";
export async function GET(request) { return (await handle(request, options)) ?? new Response("Not found", { status: 404 }); }
