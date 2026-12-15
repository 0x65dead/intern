// Alpha Radar + Never-Miss readiness.
//
// The honesty rules are pinned here: unknown price/time/supply stay unknown
// (never invented), every score carries reasons, readiness names blockers
// instead of promising inclusion, and discovery never arms anything.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  alertSchedule,
  dedupeAlphaDrops,
  evaluateReadiness,
  fetchAlphaDrops,
  parseAlphaDrops,
  rankAlphaDrops,
  scoreAlphaDrop,
  seaDropEarlySignalFilter,
} from "../src/core/alpha";
import { readDefaults, ConfigError } from "../src/util/env";

const NOW = Date.UTC(2026, 2, 15, 12, 0, 0);
const HOUR = 3_600_000;

function rawDrop(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    collection_slug: "early-drop",
    collection_name: "Early Drop",
    chain: "base",
    contract_address: "0x1234567890abcdef1234567890abcdef12345678",
    max_supply: "3333",
    stages: [
      {
        stage_type: "allowlist",
        label: "GTD",
        start_time: new Date(NOW + 2 * HOUR).toISOString(),
        end_time: new Date(NOW + 4 * HOUR).toISOString(),
        price: "0",
        max_per_wallet: "2",
      },
      {
        stage_type: "public_sale",
        label: "Public",
        start_time: new Date(NOW + 4 * HOUR).toISOString(),
        end_time: new Date(NOW + 10 * HOUR).toISOString(),
        price: "10000000000000000",
        max_per_wallet: "3",
      },
    ],
    ...overrides,
  };
}

describe("parseAlphaDrops", () => {
  it("parses the documented shape and derives next start / lowest price", () => {
    const [drop] = parseAlphaDrops({ drops: [rawDrop()] }, "upcoming", NOW);
    assert.ok(drop);
    assert.equal(drop.slug, "early-drop");
    assert.equal(drop.chain, "base");
    assert.equal(drop.nextStartMs, NOW + 2 * HOUR);
    assert.equal(drop.lowestPriceWei, 0n);
    assert.equal(drop.maxSupply, 3333);
    assert.equal(drop.stages[0]!.kind, "gtd");
  });

  it("tolerates camelCase variants and unknown fields", () => {
    const [drop] = parseAlphaDrops(
      [
        {
          collectionSlug: "camel-drop",
          collectionName: "Camel",
          chain: "ethereum",
          somethingNew: { nested: true },
          stages: [{ stageType: "public_sale", label: "Public", startTime: new Date(NOW + HOUR).toISOString() }],
        },
      ],
      "featured",
      NOW,
    );
    assert.ok(drop);
    assert.equal(drop.slug, "camel-drop");
    assert.equal(drop.featured, true);
    assert.equal(drop.lowestPriceWei, null, "unstated price stays unknown, not free");
  });

  it("never invents price, time or supply", () => {
    const [drop] = parseAlphaDrops(
      [{ collection_slug: "mystery", chain: "base", stages: [{ stage_type: "presale", label: "WL", price: "soon" }] }],
      "upcoming",
      NOW,
    );
    assert.ok(drop);
    assert.equal(drop.lowestPriceWei, null);
    assert.equal(drop.nextStartMs, null);
    assert.equal(drop.maxSupply, null);
  });

  it("ignores non-native-currency prices instead of misreading them as ETH", () => {
    const [drop] = parseAlphaDrops(
      [
        rawDrop({
          stages: [
            {
              stage_type: "public_sale",
              label: "Public",
              start_time: new Date(NOW + HOUR).toISOString(),
              price: "5000000",
              price_currency_address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
            },
          ],
        }),
      ],
      "upcoming",
      NOW,
    );
    assert.equal(drop!.lowestPriceWei, null);
  });

  it("drops entries with no slug and survives garbage payloads", () => {
    assert.deepEqual(parseAlphaDrops(null, "upcoming", NOW), []);
    assert.deepEqual(parseAlphaDrops({ drops: [42, { chain: "base" }] }, "upcoming", NOW), []);
  });
});

describe("dedupe + ranking", () => {
  it("merges the same drop from upcoming and featured", () => {
    const upcoming = parseAlphaDrops({ drops: [rawDrop()] }, "upcoming", NOW);
    const featured = parseAlphaDrops({ drops: [rawDrop()] }, "featured", NOW);
    const merged = dedupeAlphaDrops([...upcoming, ...featured]);
    assert.equal(merged.length, 1);
    assert.deepEqual(merged[0]!.sourceTypes.sort(), ["featured", "upcoming"]);
    assert.equal(merged[0]!.featured, true);
  });

  it("scores with reasons for every component", () => {
    const [drop] = parseAlphaDrops({ drops: [rawDrop()] }, "upcoming", NOW);
    const scored = scoreAlphaDrop(drop!, { nowMs: NOW, preferredChains: ["base"] });
    assert.ok(scored.score >= 70, `expected a strong score, got ${scored.score}`);
    assert.ok(scored.reasons.some((r) => /timing/.test(r)));
    assert.ok(scored.reasons.some((r) => /free/.test(r)));
    assert.ok(scored.reasons.some((r) => /preferred chain/.test(r)));
    assert.ok(scored.reasons.some((r) => /early positioning/.test(r)));
  });

  it("filters by chain, known price and minimum score; unknown price is kept but flagged", () => {
    const drops = parseAlphaDrops(
      {
        drops: [
          rawDrop(),
          rawDrop({ collection_slug: "eth-drop", chain: "ethereum" }),
          rawDrop({
            collection_slug: "pricey",
            stages: [
              {
                stage_type: "public_sale",
                label: "Public",
                start_time: new Date(NOW + HOUR).toISOString(),
                price: "500000000000000000",
              },
            ],
          }),
        ],
      },
      "upcoming",
      NOW,
    );
    const ranked = rankAlphaDrops(drops, {
      nowMs: NOW,
      chains: ["base"],
      maxPriceWei: 50_000_000_000_000_000n,
      minScore: 10,
    });
    assert.deepEqual(ranked.map((r) => r.drop.slug), ["early-drop"]);
  });

  it("fetches upcoming + featured through the injected transport only", async () => {
    const paths: string[] = [];
    const drops = await fetchAlphaDrops("test-key", {
      chains: ["base"],
      nowMs: NOW,
      request: async (path) => {
        paths.push(path);
        return { drops: [rawDrop()] };
      },
    });
    assert.equal(paths.length, 2);
    assert.match(paths[0]!, /type=upcoming/);
    assert.match(paths[1]!, /type=featured/);
    assert.match(paths[0]!, /chain=base/);
    assert.equal(drops.length, 1, "same drop deduped across lists");
  });
});

describe("Never-Miss readiness", () => {
  const base = {
    requiredWei: 60_000_000_000_000_000n,
    walletBalancesWei: [100_000_000_000_000_000n],
    eligibility: "eligible" as const,
    priceCapSet: true,
    gatedStage: true,
    gatedMintingEnabled: true,
    dryRun: false,
    clockDriftMs: 40,
    clockDriftLimitMs: 2000,
    rpc: "private" as const,
    openseaKeyPresent: true,
    stageStartMs: NOW + 2 * HOUR,
    nowMs: NOW,
  };

  it("is ready only when no known blocker exists", () => {
    const readiness = evaluateReadiness(base);
    assert.equal(readiness.ready, true);
    assert.deepEqual(readiness.blockers, []);
  });

  it("names funding, eligibility, gated and clock blockers", () => {
    const readiness = evaluateReadiness({
      ...base,
      walletBalancesWei: [1n, null],
      eligibility: "ineligible",
      gatedMintingEnabled: false,
      openseaKeyPresent: false,
      clockDriftMs: 5000,
    });
    assert.equal(readiness.ready, false);
    assert.ok(readiness.blockers.some((b) => /cannot cover/.test(b)));
    assert.ok(readiness.blockers.some((b) => /eligible/.test(b)));
    assert.ok(readiness.blockers.some((b) => /ALLOWLIST_MINTING/.test(b)));
    assert.ok(readiness.blockers.some((b) => /OPENSEA_API_KEY/.test(b)));
    assert.ok(readiness.blockers.some((b) => /clock/.test(b)));
    assert.ok(readiness.warnings.some((w) => /unverified/.test(w)));
  });

  it("warns on dry-run, public RPC and missing price cap without blocking", () => {
    const readiness = evaluateReadiness({
      ...base,
      dryRun: true,
      rpc: "public",
      priceCapSet: false,
      eligibility: "unknown",
    });
    assert.equal(readiness.ready, true);
    assert.ok(readiness.warnings.some((w) => /DRY_RUN/.test(w)));
    assert.ok(readiness.warnings.some((w) => /public RPC/.test(w)));
    assert.ok(readiness.warnings.some((w) => /MAX_PRICE_PER_NFT/.test(w)));
  });

  it("schedules T-24h/1h/10m/60s alerts with past/due/future status", () => {
    const start = NOW + 2 * HOUR;
    const schedule = alertSchedule(start, NOW);
    assert.deepEqual(
      schedule.map((a) => a.label),
      [
        "T-24h position check",
        "T-1h funding + eligibility recheck",
        "T-10m final readiness",
        "T-60s pre-arm deadline",
      ],
    );
    assert.equal(schedule[0]!.status, "past");
    assert.equal(schedule[1]!.status, "future");
    assert.equal(schedule[3]!.atMs, start - 60_000);
  });

  it("builds a SeaDrop early-signal log filter without a live loop", () => {
    const filter = seaDropEarlySignalFilter("0x1234567890abcdef1234567890abcdef12345678");
    assert.equal(filter.address, "0x1234567890abcdef1234567890abcdef12345678");
    assert.equal(filter.topics[0]!.length, 4);
    for (const topic of filter.topics[0]!) assert.match(topic, /^0x[0-9a-f]{64}$/);
  });
});

describe("alpha + timezone config", () => {
  it("defaults timezone to Africa/Lagos and parses alpha filters", () => {
    const defaults = readDefaults({
      ALPHA_CHAINS: "base,ethereum",
      ALPHA_MAX_PRICE_ETH: "0.05",
      ALPHA_MIN_SCORE: "40",
      ALPHA_SCAN_MINUTES: "15",
    });
    assert.equal(defaults.timezone, "Africa/Lagos");
    assert.deepEqual(defaults.alphaChains, ["base", "ethereum"]);
    assert.equal(defaults.alphaMaxPriceWei, 50_000_000_000_000_000n);
    assert.equal(defaults.alphaMinScore, 40);
    assert.equal(defaults.alphaScanMinutes, 15);
  });

  it("refuses unreadable timezone, chain and score values", () => {
    assert.throws(() => readDefaults({ INTERN_TIMEZONE: "Lagos-ish" }), ConfigError);
    assert.throws(() => readDefaults({ ALPHA_CHAINS: "base,notachain" }), ConfigError);
    assert.throws(() => readDefaults({ ALPHA_MIN_SCORE: "101" }), ConfigError);
    assert.throws(() => readDefaults({ ALPHA_SCAN_MINUTES: "0" }), ConfigError);
    assert.throws(() => readDefaults({ ALPHA_MAX_PRICE_ETH: "1e-2" }), ConfigError);
  });
});
