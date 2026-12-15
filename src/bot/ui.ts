// The native Telegram design system: cards, pills, bars and local times.
//
// Telegram gives a bot text, a handful of HTML tags and buttons. The redesign
// is built from exactly that — no Mini App, no web view, nothing that widens
// the surface of a process holding private keys:
//
//   - One primary action per screen (blue), final arm green, cancel red.
//     Colour is hierarchy only; every label reads correctly without it.
//   - Cards are blockquotes; audit detail sits in an expandable blockquote so
//     the first screen is the decision and the second tap is the evidence.
//   - Times render in the operator's timezone (INTERN_TIMEZONE, default
//     Africa/Lagos). Display only — mint timing never reads this module.
//
// Everything here is pure string building over already-known state. No I/O, no
// RPC: painting a menu must never wait on the network.

import { blockquote, bold, esc } from "./api";

export const DEFAULT_TIMEZONE = "Africa/Lagos";

/** True when `tz` is an IANA zone this runtime can format with. */
export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * "15 Dec, 14:00 Africa/Lagos" — the wall-clock time an operator plans around.
 * An invalid zone falls back to UTC and says so, rather than throwing on a
 * render path or silently showing a time in the wrong zone.
 */
export function formatInTimezone(ms: number, timeZone: string = DEFAULT_TIMEZONE): string {
  const zone = isValidTimezone(timeZone) ? timeZone : "UTC";
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(ms));
  // en-GB gives "15 Dec, 14:00"; keep it, then name the zone explicitly.
  return `${parts} ${zone === "UTC" && timeZone !== "UTC" ? "UTC (bad INTERN_TIMEZONE)" : zone}`;
}

/** "14:00:09 Africa/Lagos" for footers and countdowns. */
export function formatClockInTimezone(ms: number, timeZone: string = DEFAULT_TIMEZONE): string {
  const zone = isValidTimezone(timeZone) ? timeZone : "UTC";
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(new Date(ms));
  return `${time} ${zone}`;
}

/** A status pill in text form: "● LIVE", "◐ ARMED", "○ ENDED". */
export function pill(kind: "live" | "armed" | "ended" | "ready" | "warn" | "off", label: string): string {
  const dot =
    kind === "live" || kind === "ready"
      ? "●"
      : kind === "armed"
        ? "◐"
        : kind === "warn"
          ? "▲"
          : "○";
  return `${dot} ${label}`;
}

/** "████████░░ 80%" — supply/countdown at a glance. Clamped, never NaN. */
export function progressBar(done: number, total: number, width = 10): string {
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0) {
    return `${"░".repeat(width)} —`;
  }
  const ratio = Math.min(1, Math.max(0, done / total));
  const filled = Math.round(ratio * width);
  return `${"█".repeat(filled)}${"░".repeat(width - filled)} ${Math.round(ratio * 100)}%`;
}

/** Label/value line inside a card. Both sides are escaped here. */
export function kv(label: string, value: string): string {
  return `${esc(label)}: ${bold(value)}`;
}

/**
 * A card from plain-text lines. Lines are escaped; pass pre-built HTML only
 * through `cardHtml` so the escaping contract stays obvious at the call site.
 */
export function card(lines: string[]): string {
  return blockquote(lines.map(esc).join("\n"));
}

export function cardHtml(htmlLines: string[]): string {
  return blockquote(htmlLines.join("\n"));
}

/** Collapsed audit detail: first line is the summary Telegram shows. */
export function details(summary: string, htmlLines: string[]): string {
  return blockquote([bold(summary), ...htmlLines].join("\n"), true);
}

/** Screen title with an optional status pill on the same line. */
export function title(text: string, status?: string): string {
  return status ? `${bold(text)}  ${esc(status)}` : bold(text);
}
