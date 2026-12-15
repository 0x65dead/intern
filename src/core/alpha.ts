// Alpha Radar + Never-Miss readiness.
//
// Honest scope, stated once: this is early *discovery* and *readiness*, not
// guaranteed alpha and not a guarantee against missing a mint. No score here
// predicts floor price, demand or profit, and no readiness checklist defeats
// sequencer latency, a sold-out stage, ineligibility, or an RPC/OpenSea
// outage. What it does do is surface upcoming drops early, rank them by
// transparent rules with the reasons attached, and name every blocker between
// the operator and a clean arm — while there is still time to fix it.
//
// Alert-first by construction: nothing in this module signs, arms or spends.
// The only path to a transaction remains the existing explicit confirm under
// the operator's price cap.

import { id as keccakId } from "ethers";
import { CHAINS, resolveChain } from "./chains";
import { openSeaRequest } from "./opensea";
import { stageKindOf } from "./stagekind";

export type AlphaDropType = "upcoming" | "featured" | "recently_minted";

export interface AlphaStage {
  label: string;
  type: string;
  kind: string;
  startMs: number | null;
  endMs: number | null;
  /** Native-currency price in wei, or null when OpenSea did not state one. */
  priceWei: bigint | null;
  maxPerWallet: number | null;
}

export interface AlphaDrop {
  slug: string;
  name: string;
  chain: string;
  contractAddress: string | null;
  imageUrl: string | null;
  sourceTypes: AlphaDropType[];
  featured: boolean;
  stages: AlphaStage[];
  /** Earliest stage start still ahead (or live), else earliest known start. */
  nextStartMs: number | null;
  /** Lowest stated native price across stages, else null — never invented. */
  lowestPriceWei: bigint | null;
  maxSupply: number | null;
  totalSupply: number | null;
}

export interface ScoredAlphaDrop {
  drop: AlphaDrop;
  score: number;
  reasons: string[];
}

// ── defensive parsing ────────────────────────────────────────────────────────
//
// The drops list is scheduling information from a third party. Unknown fields
// are tolerated, missing fields stay null, and a value that cannot be read
// strictly is "not stated" — a guessed price or start time is how an operator
// arms the wrong drop at the wrong hour.

type Raw = Record<string, unknown>;

function asRecord(value: unknown): Raw | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Raw)
    : null;
}

function str(raw: Raw, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}

function count(raw: Raw, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
    if (typeof value === "string" && /^\d+$/.test(value.trim())) {
      const n = Number(value.trim());
      if (Number.isSafeInteger(n)) return n;
    }
  }
  return null;
}

function timeMs(raw: Raw, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === "string" && value.trim() !== "") {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      // Seconds vs milliseconds: stage times are around 1.7e9 s / 1.7e12 ms.
      return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
    }
  }
  return null;
}

const NATIVE_CURRENCY = "0x0000000000000000000000000000000000000000";

function priceWei(raw: Raw): bigint | null {
  const currency = str(raw, "price_currency_address", "priceCurrencyAddress", "currency_address");
  if (currency !== null && currency.toLowerCase() !== NATIVE_CURRENCY) return null;
  let value: unknown = raw["price"] ?? raw["price_wei"] ?? raw["priceWei"] ?? raw["mint_price"];
  const nested = asRecord(value);
  if (nested) {
    const nestedCurrency = str(nested, "contract_address", "currency_address", "address");
    if (nestedCurrency !== null && nestedCurrency.toLowerCase() !== NATIVE_CURRENCY) return null;
    value = nested["amount"] ?? nested["value"] ?? nested["wei"];
  }
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return BigInt(value.trim());
  return null;
}

function parseStage(value: unknown): AlphaStage | null {
  const raw = asRecord(value);
  if (!raw) return null;
  const type = str(raw, "stage_type", "stageType", "type") ?? "unknown";
  const label = str(raw, "label", "name") ?? type;
  return {
    label,
    type,
    kind: stageKindOf(type, label),
    startMs: timeMs(raw, "start_time", "startTime", "start"),
    endMs: timeMs(raw, "end_time", "endTime", "end"),
    priceWei: priceWei(raw),
    maxPerWallet: count(raw, "max_per_wallet", "maxPerWallet", "max_total_mintable_by_wallet"),
  };
}

function parseDrop(value: unknown, sourceType: AlphaDropType, nowMs: number): AlphaDrop | null {
  const raw = asRecord(value);
  if (!raw) return null;
  const slug = str(raw, "collection_slug", "collectionSlug", "slug");
  if (slug === null) return null;
  const chain = (str(raw, "chain") ?? "").toLowerCase();
  const stagesRaw = raw["stages"];
  const stages = (Array.isArray(stagesRaw) ? stagesRaw : [])
    .map(parseStage)
    .filter((s): s is AlphaStage => s !== null)
    .sort((a, b) => (a.startMs ?? Infinity) - (b.startMs ?? Infinity));

  const upcoming = stages
    .map((s) => s.startMs)
    .filter((ms): ms is number => ms !== null && ms >= nowMs - 60_000);
  const known = stages.map((s) => s.startMs).filter((ms): ms is number => ms !== null);
  const prices = stages
    .map((s) => s.priceWei)
    .filter((p): p is bigint => p !== null);

  return {
    slug,
    name: str(raw, "collection_name", "collectionName", "name") ?? slug,
    chain,
    contractAddress: str(raw, "contract_address", "contractAddress", "address"),
    imageUrl: str(raw, "image_url", "imageUrl", "image"),
    sourceTypes: [sourceType],
    featured: sourceType === "featured",
    stages,
    nextStartMs: upcoming.length > 0 ? Math.min(...upcoming) : known.length > 0 ? Math.min(...known) : null,
    lowestPriceWei: prices.length > 0 ? prices.reduce((a, b) => (a < b ? a : b)) : null,
    maxSupply: count(raw, "max_supply", "maxSupply", "supply", "total_supply_cap"),
    totalSupply: count(raw, "total_supply", "totalSupply", "minted", "total_minted"),
  };
}

/** Parse one `/drops?type=…` response. Tolerates `{drops:[…]}` or a bare array. */
export function parseAlphaDrops(
  raw: unknown,
  sourceType: AlphaDropType,
  nowMs: number,
): AlphaDrop[] {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(asRecord(raw)?.["drops"])
      ? (asRecord(raw)!["drops"] as unknown[])
      : [];
  return list
    .map((entry) => parseDrop(entry, sourceType, nowMs))
    .filter((d): d is AlphaDrop => d !== null);
}

/** Merge the same drop seen in several lists (upcoming + featured). */
export function dedupeAlphaDrops(drops: AlphaDrop[]): AlphaDrop[] {
  const byKey = new Map<string, AlphaDrop>();
  for (const drop of drops) {
    const key = `${drop.chain}:${drop.slug.toLowerCase()}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...drop, sourceTypes: [...drop.sourceTypes] });
      continue;
    }
    for (const type of drop.sourceTypes) {
      if (!existing.sourceTypes.includes(type)) existing.sourceTypes.push(type);
    }
    existing.featured = existing.featured || drop.featured;
    if (existing.stages.length === 0 && drop.stages.length > 0) {
      existing.stages = drop.stages;
      existing.nextStartMs = drop.nextStartMs;
      existing.lowestPriceWei = drop.lowestPriceWei;
    }
    existing.contractAddress ??= drop.contractAddress;
    existing.imageUrl ??= drop.imageUrl;
    existing.maxSupply ??= drop.maxSupply;
    existing.totalSupply ??= drop.totalSupply;
  }
  return [...byKey.values()];
}

// ── scoring ──────────────────────────────────────────────────────────────────

export interface AlphaScoreOptions {
  nowMs: number;
  preferredChains?: string[];
  maxPriceWei?: bigint | null;
  eligibility?: "eligible" | "unknown" | "ineligible";
}

const ETH = 10n ** 18n;

function ethText(wei: bigint): string {
  if (wei === 0n) return "free";
  const whole = wei / ETH;
  const frac = (wei % ETH).toString().padStart(18, "0").slice(0, 4).replace(/0+$/, "");
  return `${whole.toString()}${frac ? `.${frac}` : ""} ETH`;
}

/**
 * Transparent 0–100 signal score. Every point carries its reason; the score
 * ranks *attention*, it does not predict profit. Unknown data scores low and
 * says so, rather than being filled in with an optimistic guess.
 */
export function scoreAlphaDrop(drop: AlphaDrop, opts: AlphaScoreOptions): ScoredAlphaDrop {
  const reasons: string[] = [];
  let score = 0;

  // Timing (30): early enough to position, close enough to act.
  if (drop.nextStartMs === null) {
    reasons.push("start time not stated yet (+0 timing)");
  } else {
    const untilMs = drop.nextStartMs - opts.nowMs;
    const hours = untilMs / 3_600_000;
    const points =
      untilMs <= 0 ? 30 : hours <= 1 ? 28 : hours <= 6 ? 25 : hours <= 24 ? 22 : hours <= 72 ? 16 : hours <= 168 ? 10 : 4;
    score += points;
    reasons.push(
      untilMs <= 0
        ? `stage live or opening now (+${points} timing)`
        : `opens in ${hours < 1 ? `${Math.max(1, Math.round(hours * 60))}m` : `${hours.toFixed(hours < 10 ? 1 : 0)}h`} (+${points} timing)`,
    );
  }

  // Price (25): free/low known price is positioning-friendly; unknown is not free.
  if (drop.lowestPriceWei === null) {
    score += 5;
    reasons.push("price not stated yet — not assumed free (+5 price)");
  } else {
    const p = drop.lowestPriceWei;
    const points =
      p === 0n ? 25 : p <= ETH / 100n ? 22 : p <= ETH / 20n ? 18 : p <= ETH / 10n ? 12 : p <= ETH / 4n ? 6 : 0;
    score += points;
    reasons.push(`lowest stated price ${ethText(p)} (+${points} price)`);
    if (opts.maxPriceWei != null && p > opts.maxPriceWei) {
      reasons.push(`above your ${ethText(opts.maxPriceWei)} alpha price filter`);
    }
  }

  // Chain (15): operator preference first, supported chain second.
  const preferred = (opts.preferredChains ?? []).map((c) => c.toLowerCase());
  if (preferred.includes(drop.chain)) {
    score += 15;
    reasons.push(`${drop.chain} is a preferred chain (+15 chain)`);
  } else if (resolveChain(drop.chain)) {
    score += 8;
    reasons.push(`${drop.chain} is a supported chain (+8 chain)`);
  } else {
    reasons.push(`chain "${drop.chain || "unknown"}" is not supported by intern (+0 chain)`);
  }

  // Supply (10): scarcity signal only, and only when stated.
  if (drop.maxSupply === null) {
    reasons.push("supply not stated (+0 supply)");
  } else {
    const points = drop.maxSupply <= 1000 ? 10 : drop.maxSupply <= 3333 ? 8 : drop.maxSupply <= 10000 ? 5 : 2;
    score += points;
    reasons.push(`supply ${drop.maxSupply.toLocaleString("en-US")} (+${points} supply)`);
  }

  // Stage shape (10): a gated stage is where early positioning pays; public-only
  // is a speed race everyone enters at once.
  const kinds = new Set(drop.stages.map((s) => s.kind));
  const hasGated = [...kinds].some((k) => k !== "public" && k !== "unknown");
  const hasPublic = kinds.has("public");
  if (hasGated && hasPublic) {
    score += 10;
    reasons.push("gated stage before public — early positioning possible (+10 stages)");
  } else if (hasGated) {
    score += 7;
    reasons.push("gated/allowlist stage (+7 stages)");
  } else if (hasPublic) {
    score += 6;
    reasons.push("public stage only (+6 stages)");
  } else {
    reasons.push("stage types not stated (+0 stages)");
  }

  // Eligibility / completeness (10).
  if (opts.eligibility === "eligible") {
    score += 10;
    reasons.push("a loaded wallet is eligible (+10 eligibility)");
  } else if (opts.eligibility === "ineligible") {
    reasons.push("no loaded wallet is eligible (+0 eligibility)");
  } else if (opts.eligibility === "unknown") {
    score += 4;
    reasons.push("eligibility unknown — precheck before arming (+4 eligibility)");
  } else {
    const known = [drop.name !== drop.slug, drop.chain !== "", drop.nextStartMs !== null, drop.lowestPriceWei !== null, drop.maxSupply !== null]
      .filter(Boolean).length;
    const points = known * 2;
    score += points;
    reasons.push(`data completeness ${known}/5 fields stated (+${points} data)`);
  }

  if (drop.featured) reasons.push("listed as featured by OpenSea (no score — curation is not demand)");

  return { drop, score: Math.min(100, score), reasons };
}

export interface AlphaFilterOptions extends AlphaScoreOptions {
  chains?: string[];
  minScore?: number;
}

/** Dedupe, filter, score and rank: score first, then earliest start. */
export function rankAlphaDrops(drops: AlphaDrop[], opts: AlphaFilterOptions): ScoredAlphaDrop[] {
  const chains = (opts.chains ?? []).map((c) => c.toLowerCase());
  return dedupeAlphaDrops(drops)
    .filter((drop) => chains.length === 0 || chains.includes(drop.chain))
    .filter(
      (drop) =>
        opts.maxPriceWei == null ||
        drop.lowestPriceWei === null ||
        drop.lowestPriceWei <= opts.maxPriceWei,
    )
    .map((drop) => scoreAlphaDrop(drop, opts))
    .filter((scored) => scored.score >= (opts.minScore ?? 0))
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.drop.nextStartMs ?? Infinity) - (b.drop.nextStartMs ?? Infinity) ||
        a.drop.slug.localeCompare(b.drop.slug),
    );
}

// ── fetching ─────────────────────────────────────────────────────────────────

export interface FetchAlphaOptions {
  types?: AlphaDropType[];
  chains?: string[];
  limit?: number;
  nowMs?: number;
  /** Injectable for tests; defaults to the one OpenSea transport. */
  request?: (path: string) => Promise<unknown>;
}

/**
 * Scan upcoming + featured drops. Read-only discovery: this never prepares,
 * arms or signs anything.
 */
export async function fetchAlphaDrops(
  apiKey: string,
  opts: FetchAlphaOptions = {},
): Promise<AlphaDrop[]> {
  const nowMs = opts.nowMs ?? Date.now();
  const types = opts.types ?? ["upcoming", "featured"];
  const limit = Math.min(100, Math.max(1, Math.floor(opts.limit ?? 20)));
  const request =
    opts.request ??
    ((path: string) => openSeaRequest<unknown>(path, { apiKey }));

  const all: AlphaDrop[] = [];
  for (const type of types) {
    const params = new URLSearchParams({ type, limit: String(limit) });
    const chains = (opts.chains ?? []).filter((c) => resolveChain(c));
    if (chains.length > 0) params.set("chain", chains.join(","));
    const raw = await request(`/drops?${params.toString()}`);
    all.push(...parseAlphaDrops(raw, type, nowMs));
  }
  return dedupeAlphaDrops(all);
}

// ── Never-Miss readiness ─────────────────────────────────────────────────────

export interface ReadinessInput {
  /** Known total cost in wei (price × quantity + gas ceiling), or null. */
  requiredWei: bigint | null;
  /** Per-wallet balances in wei; null entry = balance could not be read. */
  walletBalancesWei: (bigint | null)[];
  eligibility: "eligible" | "unknown" | "ineligible" | "public";
  priceCapSet: boolean;
  gatedStage: boolean;
  gatedMintingEnabled: boolean;
  dryRun: boolean;
  /** Measured clock uncertainty in ms, or null when unmeasured. */
  clockDriftMs: number | null;
  clockDriftLimitMs: number;
  rpc: "private" | "public" | "unknown";
  openseaKeyPresent: boolean;
  stageStartMs: number | null;
  nowMs: number;
}

export interface Readiness {
  ready: boolean;
  blockers: string[];
  warnings: string[];
  checklist: string[];
  nextAction: string;
}

/**
 * Every known reason a mint would miss, named while it can still be fixed.
 * "Ready" means no known blocker — never a promise of inclusion.
 */
export function evaluateReadiness(input: ReadinessInput): Readiness {
  const blockers: string[] = [];
  const warnings: string[] = [];
  const checklist: string[] = [];

  if (input.walletBalancesWei.length === 0) {
    blockers.push("no wallets loaded");
    checklist.push("Load mint wallets (PRIVATE_KEYS in .env — never over Telegram)");
  } else if (input.requiredWei === null) {
    warnings.push("total cost not known yet, so funding cannot be verified");
    checklist.push("Check the drop to learn price × quantity + gas ceiling");
  } else {
    const short = input.walletBalancesWei.filter(
      (b) => b !== null && b < input.requiredWei!,
    ).length;
    const unread = input.walletBalancesWei.filter((b) => b === null).length;
    if (short > 0) {
      blockers.push(`${short} wallet(s) cannot cover the known total cost`);
      checklist.push(`Fund the short wallet(s) to at least ${ethText(input.requiredWei)} each`);
    }
    if (unread > 0) {
      warnings.push(`${unread} wallet balance(s) could not be read — funding unverified`);
      checklist.push("Re-check balances before arming");
    }
    if (short === 0 && unread === 0) checklist.push("Wallets funded for the known total cost ✓");
  }

  if (input.eligibility === "ineligible") {
    blockers.push("no loaded wallet is eligible for this stage");
    checklist.push("Use an eligible wallet or wait for a stage you qualify for");
  } else if (input.eligibility === "unknown") {
    warnings.push("eligibility unknown — an ineligible wallet reverts at T-0");
    checklist.push("Run the eligibility precheck (needs OPENSEA_API_KEY + scoped token)");
  } else {
    checklist.push("Eligibility confirmed for this stage ✓");
  }

  if (!input.priceCapSet) {
    warnings.push("no MAX_PRICE_PER_NFT cap set — a changed price is bounded only by balance");
    checklist.push("Set MAX_PRICE_PER_NFT before arming");
  } else {
    checklist.push("Price cap set ✓");
  }

  if (input.gatedStage && !input.gatedMintingEnabled) {
    blockers.push("gated stage, but ALLOWLIST_MINTING is off");
    checklist.push("Set ALLOWLIST_MINTING=1 to let intern fire at gated stages");
  }
  if (input.gatedStage && !input.openseaKeyPresent) {
    blockers.push("gated stage needs OPENSEA_API_KEY for the signed stage");
    checklist.push("Set OPENSEA_API_KEY");
  }
  if (input.dryRun) {
    warnings.push("DRY_RUN is on — the bot will rehearse and broadcast nothing");
    checklist.push("Turn DRY_RUN off only when you mean to spend");
  }
  if (input.clockDriftMs === null) {
    warnings.push("clock drift unmeasured — T-0 could fire early or late");
    checklist.push("Run `intern clock` and let the bot sync before the stage");
  } else if (input.clockDriftMs > input.clockDriftLimitMs) {
    blockers.push(
      `clock uncertainty ${input.clockDriftMs}ms exceeds the ${input.clockDriftLimitMs}ms limit`,
    );
    checklist.push("Fix the host clock (NTP) before arming");
  }
  if (input.rpc === "public") {
    warnings.push("public RPC only — likely too slow for a contested mint");
    checklist.push("Set a private RPC (RPC_URL_<CHAIN>) — the biggest speed factor");
  } else if (input.rpc === "unknown") {
    warnings.push("RPC quality unknown");
  }
  if (input.stageStartMs === null) {
    warnings.push("stage start time not known — alerts and pre-arm cannot be scheduled");
    checklist.push("Watch the drop until its stage time is published");
  } else if (input.stageStartMs - input.nowMs < 60_000 && input.stageStartMs > input.nowMs) {
    warnings.push("stage opens in under 60s — pre-arm window is closing");
    checklist.push("Arm now; pre-signing needs the T-60s lead");
  } else {
    checklist.push("Arm before T-60s so pre-signing completes ahead of the race");
  }

  const ready = blockers.length === 0;
  return {
    ready,
    blockers,
    warnings,
    checklist,
    nextAction: blockers[0] ?? warnings[0] ?? "Ready to arm — confirm on the panel before T-60s.",
  };
}

export interface AlertPoint {
  label: string;
  leadMs: number;
  atMs: number;
  status: "past" | "due" | "future";
}

/** T-24h / T-1h / T-10m / T-60s alert + pre-arm schedule for a stage start. */
export function alertSchedule(stageStartMs: number, nowMs: number): AlertPoint[] {
  const points: { label: string; leadMs: number }[] = [
    { label: "T-24h position check", leadMs: 24 * 3_600_000 },
    { label: "T-1h funding + eligibility recheck", leadMs: 3_600_000 },
    { label: "T-10m final readiness", leadMs: 600_000 },
    { label: "T-60s pre-arm deadline", leadMs: 60_000 },
  ];
  return points.map(({ label, leadMs }) => {
    const atMs = stageStartMs - leadMs;
    return {
      label,
      leadMs,
      atMs,
      status: atMs < nowMs - 60_000 ? "past" : atMs <= nowMs ? "due" : "future",
    };
  });
}

// ── on-chain early signal (helper only) ──────────────────────────────────────
//
// The next discovery source after the OpenSea calendar is SeaDrop itself: a
// creator configuring a drop emits events before the stage opens. This helper
// builds the log filter for that watcher; the live subscription loop is
// deliberately not in this change — an untested always-on listener in a
// key-holding process is how a bot dies silently before the drop it watches.

export const SEADROP_EARLY_EVENTS = [
  "PublicDropUpdated(address,(uint80,uint48,uint48,uint16,uint16,bool))",
  "AllowListUpdated(address,bytes32,address[],uint48,uint48)",
  "SignerUpdated(address,address,bool)",
  "SeaDropTokenDeployed(address,address)",
] as const;

export function seaDropEarlySignalFilter(contractAddress?: string): {
  address?: string;
  topics: string[][];
} {
  return {
    ...(contractAddress ? { address: contractAddress } : {}),
    topics: [SEADROP_EARLY_EVENTS.map((signature) => keccakId(signature))],
  };
}

export const SUPPORTED_ALPHA_CHAINS = CHAINS.map((c) => c.key);
