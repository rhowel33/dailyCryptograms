import { timingSafeEqual } from "node:crypto";
import { buildReport } from "@/lib/metrics-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function tokenMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * GET /api/stats?days=30
 * Authorization: Bearer <METRICS_TOKEN>   (or ?token=<METRICS_TOKEN>)
 *
 * Returns aggregate usage numbers. 404s unless METRICS_TOKEN is set, so the
 * report is never public by accident.
 */
export async function GET(req: Request): Promise<Response> {
  const expected = process.env.METRICS_TOKEN;
  if (!expected) return new Response("Not found", { status: 404 });

  const url = new URL(req.url);
  const auth = req.headers.get("authorization");
  const given =
    (auth?.startsWith("Bearer ") ? auth.slice(7) : null) ??
    url.searchParams.get("token") ??
    "";
  if (!tokenMatches(given, expected)) {
    return new Response("Unauthorized", { status: 401 });
  }

  const requested = Number.parseInt(url.searchParams.get("days") ?? "30", 10);
  const days = Number.isInteger(requested)
    ? Math.min(Math.max(requested, 1), 3650)
    : 30;

  return Response.json(buildReport(days), {
    headers: { "Cache-Control": "no-store" },
  });
}
