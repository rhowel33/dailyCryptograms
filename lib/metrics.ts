// Client-side usage tracking. Fire-and-forget: a failed or blocked request
// never affects the game. See lib/metrics-schema.ts for what gets sent.

import { localDateKey } from "./daily";
import type { MetricEvent, Mode } from "./metrics-schema";

const ENDPOINT = "/api/events";

export function track(event: MetricEvent): void {
  if (typeof window === "undefined") return;
  try {
    const body = JSON.stringify(event);
    // sendBeacon survives page unloads, which matters for the Random button
    // (it navigates away immediately after tracking).
    if (typeof navigator.sendBeacon === "function") {
      const blob = new Blob([body], { type: "application/json" });
      if (navigator.sendBeacon(ENDPOINT, blob)) return;
    }
    void fetch(ENDPOINT, {
      method: "POST",
      body,
      headers: { "Content-Type": "application/json" },
      keepalive: true,
    }).catch(() => {});
  } catch {
    // ignore — analytics must never break the page
  }
}

// Holds only the last local date this browser reported as active. It's how
// we count daily visitors without giving anyone an ID: the browser itself
// remembers "already counted today" and the server just increments a number.
const ACTIVE_KEY = "dc-metrics-active";

/**
 * Report this browser as an active visitor for today, at most once per local
 * day. Skipped entirely if localStorage is unavailable — undercounting a few
 * private-mode visitors beats double-counting them on every page load.
 */
export function trackDailyActive(mode: Mode): void {
  if (typeof window === "undefined") return;
  try {
    const ls = window.localStorage;
    const today = localDateKey();
    const last = ls.getItem(ACTIVE_KEY);
    if (last === today) return;
    // "New" means this browser has never touched the site. Players from
    // before metrics existed already have other dc-* keys (progress, streak,
    // theme), so they're correctly counted as returning.
    let isNew = last === null;
    if (isNew) {
      for (let i = 0; i < ls.length; i++) {
        const key = ls.key(i);
        if (key && key.startsWith("dc-") && key !== ACTIVE_KEY) {
          isNew = false;
          break;
        }
      }
    }
    ls.setItem(ACTIVE_KEY, today);
    const touch = window.matchMedia?.("(pointer: coarse)").matches ?? false;
    track({ type: "active", mode, isNew, touch });
  } catch {
    // storage disabled — skip
  }
}
