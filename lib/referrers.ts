// Classifies where a visit came from, for the anonymous usage metrics.
//
// The client sends only the referring site's hostname (browsers already strip
// the path for cross-site links, and search engines never pass the query).
// Known sources collapse to a short name ("google", "reddit") so regional and
// mobile variants count together; anything unknown is kept as its hostname.

export const SOURCE_KINDS = ["search", "social", "other", "shared", "direct"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

// Kinds a referring site can fall into ("shared" and "direct" have no host).
export type ReferrerKind = Extract<SourceKind, "search" | "social" | "other">;

type Known = { name: string; kind: ReferrerKind; domains: string[] };

// `domains` match the host itself or any subdomain of it. Android app
// referrers (android-app://<package>) arrive as the package name.
const KNOWN: Known[] = [
  // --- search
  {
    name: "google",
    kind: "search",
    domains: ["com.google.android.googlequicksearchbox", "com.google.android.gsa"],
  },
  { name: "bing", kind: "search", domains: ["bing.com"] },
  { name: "duckduckgo", kind: "search", domains: ["duckduckgo.com"] },
  { name: "yahoo", kind: "search", domains: ["search.yahoo.com", "search.yahoo.co.jp"] },
  { name: "ecosia", kind: "search", domains: ["ecosia.org"] },
  { name: "brave", kind: "search", domains: ["search.brave.com"] },
  { name: "yandex", kind: "search", domains: ["yandex.ru", "yandex.com", "ya.ru"] },
  { name: "baidu", kind: "search", domains: ["baidu.com"] },
  { name: "startpage", kind: "search", domains: ["startpage.com"] },
  { name: "kagi", kind: "search", domains: ["kagi.com"] },
  { name: "qwant", kind: "search", domains: ["qwant.com"] },
  // --- social
  { name: "reddit", kind: "social", domains: ["reddit.com", "redd.it", "com.reddit.frontpage"] },
  {
    name: "facebook",
    kind: "social",
    domains: ["facebook.com", "fb.com", "fb.me", "com.facebook.katana", "com.facebook.orca"],
  },
  { name: "instagram", kind: "social", domains: ["instagram.com", "com.instagram.android"] },
  { name: "x", kind: "social", domains: ["x.com", "twitter.com", "t.co", "com.twitter.android"] },
  { name: "threads", kind: "social", domains: ["threads.net", "threads.com"] },
  { name: "bluesky", kind: "social", domains: ["bsky.app"] },
  { name: "mastodon", kind: "social", domains: ["mastodon.social"] },
  { name: "linkedin", kind: "social", domains: ["linkedin.com", "lnkd.in", "com.linkedin.android"] },
  { name: "pinterest", kind: "social", domains: ["pinterest.com", "pin.it"] },
  { name: "tumblr", kind: "social", domains: ["tumblr.com"] },
  { name: "tiktok", kind: "social", domains: ["tiktok.com"] },
  { name: "youtube", kind: "social", domains: ["youtube.com", "youtu.be"] },
  { name: "discord", kind: "social", domains: ["discord.com", "discordapp.com", "com.discord"] },
  { name: "hackernews", kind: "social", domains: ["news.ycombinator.com"] },
  // --- other, but worth a readable name
  { name: "gmail", kind: "other", domains: ["mail.google.com", "com.google.android.gm"] },
  { name: "outlook", kind: "other", domains: ["outlook.live.com", "outlook.office.com"] },
  { name: "chatgpt", kind: "other", domains: ["chatgpt.com", "chat.openai.com"] },
  { name: "perplexity", kind: "other", domains: ["perplexity.ai"] },
];

// google.com, google.co.uk, google.com.au, google.de, ... (search pages only:
// other Google subdomains like docs.google.com fall through as plain hosts).
const GOOGLE_SEARCH = /^google\.(?:com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/;

// Visits from the site itself aren't a traffic source.
const OWN_DOMAINS = ["dailycryptograms.com", "localhost"];

const HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;
export const MAX_HOST_LENGTH = 100;

const matches = (host: string, domain: string) =>
  host === domain || host.endsWith(`.${domain}`);

/** Lowercases and trims common prefixes. Returns null if not a plausible host. */
export function normalizeHost(raw: string): string | null {
  let host = raw.trim().toLowerCase().replace(/\.$/, "");
  if (host.length === 0 || host.length > MAX_HOST_LENGTH || !HOST_RE.test(host)) {
    return null;
  }
  host = host.replace(/^(?:www|m|mobile)\./, "");
  return host;
}

/**
 * Maps a referring hostname to a display name and kind. Returns null for the
 * site's own domains (and anything that isn't a valid hostname).
 */
export function classifyReferrer(
  rawHost: string
): { name: string; kind: ReferrerKind } | null {
  const host = normalizeHost(rawHost);
  if (!host) return null;
  if (OWN_DOMAINS.some((d) => matches(host, d))) return null;
  if (GOOGLE_SEARCH.test(host)) return { name: "google", kind: "search" };
  for (const k of KNOWN) {
    if (k.domains.some((d) => matches(host, d))) return { name: k.name, kind: k.kind };
  }
  return { name: host, kind: "other" };
}
