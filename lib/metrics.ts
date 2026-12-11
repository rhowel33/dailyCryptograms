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

// Set once this tab has reported where the visit came from. sessionStorage is
// per tab and cleared when it closes, so reloads and moving between puzzles
// don't count as new visits, but coming back another time does.
const SOURCE_KEY = "dc-metrics-source";
// Added to links made by the Share button (see WinModal).
export const SHARE_REF_PARAM = "ref";
export const SHARE_REF_VALUE = "share";

/**
 * Report where this visit came from: a Share-button link, another site
 * (hostname only), or nowhere (direct). Also strips ?ref=share from the
 * address bar so a bookmark or re-share of the page doesn't carry it.
 */
export function trackSource(): void {
  if (typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    const shared = url.searchParams.get(SHARE_REF_PARAM) === SHARE_REF_VALUE;
    if (shared) {
      url.searchParams.delete(SHARE_REF_PARAM);
      window.history.replaceState(
        window.history.state,
        "",
        url.pathname + url.search + url.hash
      );
    }

    const ss = window.sessionStorage;
    if (ss.getItem(SOURCE_KEY)) return;
    ss.setItem(SOURCE_KEY, "1");

    let host: string | null = null;
    if (!shared && document.referrer) {
      try {
        host = new URL(document.referrer).hostname || null;
      } catch {
        host = null;
      }
      // A new tab opened from a link on this site: not a new arrival.
      if (host === window.location.hostname) return;
    }
    track({ type: "source", shared, host });
  } catch {
    // storage disabled — skip
  }
}
