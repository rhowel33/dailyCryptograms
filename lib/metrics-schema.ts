// Shape of the anonymous usage events the client sends to /api/events.
//
// Nothing here identifies a person or a browser: no IDs, no cookies, no
// fingerprints. The server only ever turns these into aggregate counters
// (see lib/metrics-store.ts) and never stores the raw events.

import { MAX_HOST_LENGTH } from "./referrers";

export const MODES = ["daily", "archive", "random"] as const;
export type Mode = (typeof MODES)[number];

export const SHARE_METHODS = ["native", "clipboard"] as const;
export type ShareMethod = (typeof SHARE_METHODS)[number];

export type MetricEvent =
  // Where a visit came from, sent once per browser tab session. `shared` is
  // true when the visitor followed a link from the Share button (?ref=share);
  // otherwise `host` is the referring site's hostname, or null when there was
  // no referrer (typed URL, bookmark, link opened from most apps).
  | { type: "source"; shared: boolean; host: string | null }
  // Sent at most once per browser per local day. `isNew` is true the first
  // time a browser ever reports in; `touch` is a phone/tablet-style device.
  | { type: "active"; mode: Mode; isNew: boolean; touch: boolean }
  // A puzzle page was loaded.
  | { type: "view"; mode: Mode }
  // First letter typed (or first hint) on a puzzle.
  | { type: "start"; mode: Mode; puzzle: number }
  | {
      type: "solve";
      mode: Mode;
      puzzle: number;
      hints: number;
      durationMs: number | null;
    }
  | { type: "hint"; mode: Mode; puzzle: number }
  | { type: "clear"; mode: Mode }
  // "Random puzzle" / "Try another" pressed, from whichever mode.
  | { type: "random"; mode: Mode }
  | { type: "share"; method: ShareMethod }
  // Daily streak length right after a daily solve.
  | { type: "streak"; streak: number };

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isMode = (v: unknown): v is Mode =>
  typeof v === "string" && (MODES as readonly string[]).includes(v);

const isCount = (v: unknown, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;

/**
 * Strictly validates an untrusted payload. Anything unexpected is rejected
 * outright so a hand-crafted request can't invent new counter keys.
 * Puzzle-number range checks happen in the store, which knows today's date.
 */
export function parseEvent(raw: unknown): MetricEvent | null {
  if (!isObj(raw) || typeof raw.type !== "string") return null;
  switch (raw.type) {
    case "active":
      if (!isMode(raw.mode)) return null;
      if (typeof raw.isNew !== "boolean" || typeof raw.touch !== "boolean")
        return null;
      return { type: "active", mode: raw.mode, isNew: raw.isNew, touch: raw.touch };
    case "view":
    case "clear":
    case "random":
      if (!isMode(raw.mode)) return null;
      return { type: raw.type, mode: raw.mode };
    case "start":
    case "hint":
      if (!isMode(raw.mode) || !isCount(raw.puzzle, 1_000_000)) return null;
      return { type: raw.type, mode: raw.mode, puzzle: raw.puzzle };
    case "solve": {
      if (!isMode(raw.mode) || !isCount(raw.puzzle, 1_000_000)) return null;
      if (!isCount(raw.hints, 26)) return null;
      const d = raw.durationMs;
      if (d !== null && !isCount(d, 365 * 24 * 60 * 60 * 1000)) return null;
      return {
        type: "solve",
        mode: raw.mode,
        puzzle: raw.puzzle,
        hints: raw.hints,
        durationMs: d,
      };
    }
    case "share":
      if (
        typeof raw.method !== "string" ||
        !(SHARE_METHODS as readonly string[]).includes(raw.method)
      )
        return null;
      return { type: "share", method: raw.method as ShareMethod };
    case "source": {
      if (typeof raw.shared !== "boolean") return null;
      const h = raw.host;
      if (h !== null && (typeof h !== "string" || h.length > MAX_HOST_LENGTH)) {
        return null;
      }
      // A shared link's referrer is irrelevant (usually empty anyway).
      return { type: "source", shared: raw.shared, host: raw.shared ? null : h };
    }
    case "streak":
      if (!isCount(raw.streak, 100_000)) return null;
      return { type: "streak", streak: raw.streak };
    default:
      return null;
  }
}
