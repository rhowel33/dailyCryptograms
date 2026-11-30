import { parseEvent } from "@/lib/metrics-schema";
import { recordEvent } from "@/lib/metrics-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 1024;

// Light per-IP throttle so one script can't inflate the numbers. Lives only
// in memory, keyed by the IP for at most a minute, and is never written out.
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 60;
const hits = new Map<string, { count: number; windowStart: number }>();

function rateLimited(ip: string | null, now: number): boolean {
  // Without a forwarded IP header there's nothing meaningful to key on, and
  // lumping everyone together would throttle real players.
  if (!ip) return false;
  if (hits.size > 10_000) {
    for (const [k, v] of hits) if (now - v.windowStart > WINDOW_MS) hits.delete(k);
  }
  const entry = hits.get(ip);
  if (!entry || now - entry.windowStart > WINDOW_MS) {
    hits.set(ip, { count: 1, windowStart: now });
    return false;
  }
  entry.count++;
  return entry.count > MAX_PER_WINDOW;
}

function clientIp(req: Request): string | null {
  return (
    req.headers.get("cf-connecting-ip") ??
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    req.headers.get("x-real-ip") ??
    null
  );
}

export async function POST(req: Request): Promise<Response> {
  // Always 204 — the client ignores the response, and giving forged requests
  // no feedback makes the endpoint less interesting to poke at.
  const done = () => new Response(null, { status: 204 });
  if (rateLimited(clientIp(req), Date.now())) return done();

  let text: string;
  try {
    text = await req.text();
  } catch {
    return done();
  }
  if (text.length > MAX_BODY_BYTES) return done();

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return done();
  }
  const event = parseEvent(raw);
  if (event) recordEvent(event);
  return done();
}
