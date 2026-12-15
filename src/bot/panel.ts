// The panel: one living message per chat, and the keyboards that drive it.
//
// A trading bot that answers every command with a new message buries the thing you
// are looking at under the history of how you got there. So each chat owns exactly
// one panel message, and every state change is an `editMessageText` on it. The
// message id is the session's; the panel is what the user is looking at.
//
// Two consequences shape this file:
//
//   Rendering is pure. A view is (state → text + keyboard), with no I/O, so the
//   auto-refresh loop can re-render from fresh data on a timer without any risk of
//   it also re-fetching, re-arming, or double-firing something.
//
//   Callback data is a closed vocabulary. Every button carries an action from
//   `PanelAction`, and anything not in that set is rejected out loud rather than
//   ignored — an unrecognised callback means a stale keyboard from a previous
//   version of the bot, and silently doing nothing there looks like a hung bot.
//
// Callback payloads are attacker-supplied in the same sense as message text: the
// client echoes back whatever it was given, and a modified client can send
// anything. Values are parsed and range-checked here, never trusted because we
// authored the button.

import { ChainProfile, CHAINS } from "../core/chains";
import { StageTable, actionableStage, formatClock, formatCoarse } from "../core/stages";
import { StageContext, allStageCells, stageSummaryLines } from "../core/stagetable";
import { MintPlan } from "../core/seadrop";
import { LoadedWallet, formatEth, weiToGwei } from "../core/wallets";
import { WalletEligibility, eligibilityIcon, eligibilityLabel } from "../core/eligibility";
import { shortAddress } from "../core/target";
import { InlineButton, bold, code, esc } from "./api";
import { ScoredAlphaDrop } from "../core/alpha";
import { DEFAULT_TIMEZONE, cardHtml, details, formatClockInTimezone, formatInTimezone, kv, pill, progressBar, title } from "./ui";

export interface SelectedGatedStage {
  uuid: string;
  label: string;
  startMs: number;
  endMs: number;
  eligibleWallets: LoadedWallet[];
  walletTerms: { wallet: LoadedWallet; priceWei: bigint; maxMintable: number | null; maxMintablePerToken: number | null }[];
}

/** Everything a button can ask for. Anything else is rejected. */
export const PANEL_ACTIONS = [
  "menu",
  "mint",
  "check",
  "watch",
  "stages",
  "wallets",
  "status",
  "cancel",
  // Stops the watch and nothing else. Separate from "cancel", which is global
  // by design: watching costs nothing, so the button that ends it must not be
  // able to end a mint.
  "stopwatch",
  "chain",
  "qty",
  "send",
  "gated",
  "gateddryrun",
  "dryrun",
  "fire",
  "refresh",
  "auto",
  "noop",
  "help",
  // Alpha Radar: read-only discovery. alphamint/alphawatch/alphacheck carry a
  // collection slug and enter the existing prepare/watch/check flows — they
  // never arm or sign anything by themselves.
  "alpha",
  "alphamint",
  "alphawatch",
  "alphacheck",
] as const;

export type PanelAction = (typeof PANEL_ACTIONS)[number];

export function isPanelAction(value: string): value is PanelAction {
  return (PANEL_ACTIONS as readonly string[]).includes(value);
}

/** `action:value` — the only callback_data format this bot emits. */
export function encodeCallback(action: PanelAction, value = ""): string {
  return value ? `${action}:${value}` : action;
}

export interface ParsedCallback {
  action: PanelAction;
  value: string;
}

/**
 * Parse callback data, rejecting anything unrecognised.
 *
 * Returns null rather than a default action: a stale button from an older
 * deployment must produce a visible "that button is out of date", not a silent
 * no-op and not an accidental navigation somewhere else.
 */
export function parseCallback(data: string | undefined): ParsedCallback | null {
  if (!data) return null;
  const separator = data.indexOf(":");
  const rawAction = separator === -1 ? data : data.slice(0, separator);
  const value = separator === -1 ? "" : data.slice(separator + 1);
  if (!isPanelAction(rawAction)) return null;
  return { action: rawAction, value };
}

// ── keyboards ────────────────────────────────────────────────────────────────

/**
 * Home keyboard: one wide primary action, then paired secondaries. No Cancel
 * here — there is nothing to cancel on the home screen, and a red button that
 * does nothing teaches operators to ignore the one that matters.
 */
export const MAIN_MENU: InlineButton[][] = [
  [{ text: "🎯 New mint", callback_data: encodeCallback("mint"), style: "primary" }],
  [
    { text: "🔍 Check drop", callback_data: encodeCallback("check") },
    { text: "📊 Stages", callback_data: encodeCallback("stages") },
  ],
  [
    { text: "📡 Alpha Radar", callback_data: encodeCallback("alpha") },
    { text: "👀 Watch", callback_data: encodeCallback("watch") },
  ],
  [
    { text: "👛 Wallets", callback_data: encodeCallback("wallets") },
    { text: "📈 Status", callback_data: encodeCallback("status") },
  ],
  [{ text: "❔ Help", callback_data: encodeCallback("help") }],
];

export const BACK_ONLY: InlineButton[][] = [
  [{ text: "← Home", callback_data: encodeCallback("menu") }],
];

export function cancelButton(): InlineButton {
  return { text: "❌ Cancel", callback_data: encodeCallback("cancel"), style: "danger" };
}

/** Two per row: eight chains in four rows reads better than one long column. */
export function chainKeyboard(chains: ChainProfile[] = CHAINS): InlineButton[][] {
  const rows: InlineButton[][] = [];
  for (let i = 0; i < chains.length; i += 2) {
    rows.push(
      chains.slice(i, i + 2).map((chain) => ({
        text: chain.name,
        callback_data: encodeCallback("chain", chain.key),
      })),
    );
  }
  rows.push([cancelButton()]);
  return rows;
}

export function quantityKeyboard(): InlineButton[][] {
  return [
    [1, 2, 3, 5, 10].map((n) => ({
      text: String(n),
      callback_data: encodeCallback("qty", String(n)),
    })),
    [cancelButton()],
  ];
}

/**
 * Confirm keyboard. Nothing signs until the green Arm button. It is wide and
 * alone on its row; Cancel is wide, red and separated, so a thumb aiming for
 * one cannot land on the other.
 */
export function confirmKeyboard(): InlineButton[][] {
  return [
    [{ text: "✅ Arm mint", callback_data: encodeCallback("send"), style: "success" }],
    [cancelButton()],
  ];
}

/**
 * The dry-run button, offered wherever Arm is.
 *
 * Deliberately on its own row and below Arm rather than beside it: the two do
 * very different things and a mis-tap in either direction is expensive — one
 * spends money unexpectedly, the other fails to spend it when the operator meant
 * to mint.
 */
export function dryRunButton(): InlineButton {
  return { text: "🧪 Dry run", callback_data: encodeCallback("dryrun") };
}

/** The read-only panel footer: refresh plus the auto toggle. */
export function refreshKeyboard(autoOn: boolean): InlineButton[][] {
  return [
    [
      { text: "🔄 Refresh", callback_data: encodeCallback("refresh") },
      {
        text: autoOn ? "⏱ Auto: on" : "⏱ Auto: off",
        callback_data: encodeCallback("auto", autoOn ? "off" : "on"),
      },
    ],
    [{ text: "← Home", callback_data: encodeCallback("menu") }],
  ];
}

/**
 * Alpha Radar actions: one row per drop, entering the existing flows.
 * Prepare goes to the normal mint setup (quantity → confirm → explicit Arm);
 * nothing here spends. Slugs are length-checked by the session before use.
 */
export function alphaKeyboard(scored: ScoredAlphaDrop[]): InlineButton[][] {
  const rows: InlineButton[][] = scored
    .filter(({ drop }) => Buffer.byteLength(encodeCallback("alphamint", drop.slug)) <= 64)
    .slice(0, 5)
    .map(({ drop }) => {
    const name = drop.name.length > 18 ? `${drop.name.slice(0, 17)}…` : drop.name;
    return [
      {
        text: `🎯 Prepare ${name}`,
        callback_data: encodeCallback("alphamint", drop.slug),
        style: "primary" as const,
      },
      { text: "👀 Watch", callback_data: encodeCallback("alphawatch", drop.slug) },
    ];
  });
  rows.push([
    { text: "🔄 Rescan", callback_data: encodeCallback("alpha") },
    { text: "← Home", callback_data: encodeCallback("menu") },
  ]);
  return rows;
}

// ── views ────────────────────────────────────────────────────────────────────

export interface MenuOptions {
  dryRun?: boolean;
  gatedMinting?: boolean;
  /** Formatted price cap, e.g. "0.05 ETH", or null when unset. */
  priceCap?: string | null;
  clockOffsetMs?: number;
  running?: boolean;
  timezone?: string;
}

/**
 * Home dashboard. Everything shown is already-known local state — painting the
 * menu never waits on an RPC call, so the first screen is instant and cannot
 * fail because a provider is having a bad minute.
 */
export function renderMenu(chainName: string, walletCount: number, opts: MenuOptions = {}): string {
  const ready = !opts.running;
  const lines = [
    kv("Network", chainName),
    kv("Wallets", `${walletCount} loaded`),
  ];
  if (opts.clockOffsetMs !== undefined) {
    const sign = opts.clockOffsetMs >= 0 ? "+" : "";
    lines.push(kv("Clock", `${sign}${opts.clockOffsetMs}ms correction`));
  }
  lines.push(
    kv(
      "Safety",
      [
        opts.dryRun ? "DRY-RUN ON (broadcasts nothing)" : "live mode",
        opts.gatedMinting ? "gated stages on" : "gated stages off",
        opts.priceCap ? `price cap ${opts.priceCap}` : "no price cap set",
      ].join(" · "),
    ),
  );
  if (opts.timezone) lines.push(kv("Times shown in", opts.timezone));
  return [
    title("INTERN · Mint Console", pill(ready ? "ready" : "armed", ready ? "READY" : "RUNNING")),
    esc("OpenSea SeaDrop mints, prepared early and fired at T-0."),
    "",
    cardHtml(lines),
    "",
    esc("Nothing sends until you confirm the money summary."),
  ].join("\n");
}

export function renderAskTarget(what: string): string {
  return [
    title(what),
    "",
    esc("Send one of these:"),
    cardHtml([
      `${esc("OpenSea link")} — ${code("opensea.io/collection/<slug>")}`,
      `${esc("Collection slug")} — ${code("tadaaaaaa")}`,
      `${esc("Contract address")} — ${code("0x1234…5678")} ${esc("(chain detected automatically)")}`,
    ]),
    "",
    esc("Reading a drop spends nothing. You confirm before anything is signed."),
  ].join("\n");
}

/**
 * The chain picker shown when an address has code on several chains.
 *
 * The address is restated because this panel can arrive a while after it was
 * typed, and picking a chain for the wrong address is not recoverable once the
 * mint fires.
 */
export function renderChainPicker(address: string, candidates: ChainProfile[]): string {
  return [
    bold("Which chain?"),
    "",
    `${esc("Contract code exists at")} ${code(shortAddress(address))} ${esc("on all of these:")}`,
    "",
    ...candidates.map((c) => esc(`  · ${c.name} (chain ${c.chainId})`)),
    "",
    esc("Same address, different deployments. Pick the one you mean — a wrong pick"),
    esc("mints on the wrong network."),
  ].join("\n");
}

/**
 * The stage table as Telegram HTML.
 *
 * Labelled lines per stage rather than aligned columns: Telegram renders message
 * text in a proportional font, so padded columns come out ragged, and a
 * seven-column table wraps on a phone regardless of the font. One labelled line
 * per field survives any width, and the column *meanings* still come from
 * stagetable.ts, so this cannot drift from what the CLI prints.
 */
export function renderStages(
  table: StageTable,
  chain: ChainProfile,
  fmtTime: (ms: number) => string,
  nowMs: number,
  ctx: StageContext = {},
): string {
  const lines = [title("Stages", pill("armed", chain.name.toUpperCase()))];

  if (table.rows.length === 0) {
    lines.push("", esc("No stages are configured for this drop yet. Watch it and intern will report when one appears."));
  }

  const cells = allStageCells(table, chain, fmtTime, ctx);
  for (const cell of cells) {
    const statusPill = cell.status.includes("live")
      ? pill("live", "LIVE")
      : cell.status.includes("ended")
        ? pill("ended", "ENDED")
        : pill("armed", "UPCOMING");
    lines.push(
      "",
      cardHtml([
        `${bold(cell.stage)}  ${esc(statusPill)}`,
        kv("Price", cell.price),
        kv("Window", cell.window),
        kv("Limit", `${cell.cap} per wallet`),
        kv("Status", cell.status),
        kv("Left", cell.mintsLeft),
        kv("Your wallets", cell.eligibility),
        esc(`Source: ${cell.source}`),
      ]),
    );
  }

  const summary = stageSummaryLines(
    actionableStage(table, nowMs, ctx.fire, ctx.evidence),
    formatClock,
  );
  if (summary.length > 0) {
    lines.push("");
    for (const line of summary) lines.push(bold(line));
  }

  if (table.apiNotice) {
    lines.push("", esc(`⚠ ${table.apiNotice}`));
  }
  return lines.join("\n");
}

function resolveChainSymbol(chainKey: string): string {
  return CHAINS.find((c) => c.key === chainKey)?.nativeSymbol ?? "ETH";
}

/**
 * Alpha Radar list. Signal, not financial advice and not guaranteed alpha:
 * the score ranks attention by stated rules, and every reason is shown so the
 * operator can disagree with it. Preparing a drop enters the normal flow;
 * nothing here arms or spends.
 */
export function renderAlpha(
  scored: ScoredAlphaDrop[],
  opts: { timezone?: string; scannedAtMs?: number } = {},
): string {
  const tz = opts.timezone ?? DEFAULT_TIMEZONE;
  const lines = [
    title("Alpha Radar", pill("armed", "EARLY DROPS")),
    esc("Upcoming OpenSea drops ranked by transparent rules. Signal only — not financial advice, not guaranteed alpha."),
  ];
  if (scored.length === 0) {
    lines.push(
      "",
      esc("No upcoming drops matched your filters. Loosen ALPHA_CHAINS / ALPHA_MAX_PRICE_ETH / ALPHA_MIN_SCORE, or rescan later."),
    );
  }
  for (const { drop, score, reasons } of scored.slice(0, 5)) {
    const when =
      drop.nextStartMs === null
        ? "start not stated"
        : `opens ${formatInTimezone(drop.nextStartMs, tz)}`;
    const price =
      drop.lowestPriceWei === null
        ? "price not stated"
        : drop.lowestPriceWei === 0n
          ? "free"
          : formatEth(drop.lowestPriceWei, resolveChainSymbol(drop.chain));
    lines.push(
      "",
      cardHtml([
        `${bold(drop.name)}  ${esc(`score ${score}/100`)}`,
        kv("Chain", drop.chain || "unknown"),
        kv("When", when),
        kv("Price", price),
        ...(drop.maxSupply !== null ? [kv("Supply", drop.maxSupply.toLocaleString("en-US"))] : []),
        esc(reasons.join(" · ")),
      ]),
    );
  }
  lines.push(
    "",
    esc("Prepare = normal mint setup with eligibility + funding checks. Arm still needs your explicit confirm under your price cap."),
  );
  if (opts.scannedAtMs !== undefined) {
    lines.push(esc(`Scanned ${formatClockInTimezone(opts.scannedAtMs, tz)}`));
  }
  return lines.join("\n");
}

/**
 * The pre-flight confirmation.
 *
 * Everything that costs money if it is wrong, restated in one place: which chain,
 * which contract, how much in total, and from which wallets. "Are you sure?"
 * without these numbers is a button people press without reading.
 */
export function renderConfirm(opts: {
  plan: MintPlan;
  chain: ChainProfile;
  collectionName?: string;
  quantity: number;
  wallets: LoadedWallet[];
  maxFeeWei: bigint;
  gasLimit: bigint;
  stages: StageTable;
  fireMode: string;
  nowMs: number;
  eligibility?: WalletEligibility[];
  allowlistMinting?: boolean;
  allWallets?: LoadedWallet[];
  selectedGatedStage?: SelectedGatedStage;
  timezone?: string;
}): string {
  const { plan, chain, quantity, wallets } = opts;
  const perWallet = plan.value;
  const total = perWallet * BigInt(wallets.length);
  const worstGas = opts.gasLimit * opts.maxFeeWei * BigInt(wallets.length);
  const symbol = chain.nativeSymbol;
  const startMs = plan.drop.startTime * 1000;
  const open = opts.nowMs >= startMs;

  const tz = opts.timezone ?? DEFAULT_TIMEZONE;
  const selected = opts.selectedGatedStage;
  const selectedTotal = selected
    ? selected.walletTerms.reduce((sum, term) => sum + term.priceWei * BigInt(quantity), 0n)
    : null;
  const selectedGas = selected
    ? opts.gasLimit * opts.maxFeeWei * BigInt(selected.eligibleWallets.length)
    : null;
  const mintCost = selectedTotal ?? total;
  const worstCase = selectedTotal !== null && selectedGas !== null
    ? selectedTotal + selectedGas
    : total + worstGas;
  const walletCount = selected ? selected.eligibleWallets.length : wallets.length;
  const stageLabel = selected ? selected.label : "Public";
  const stageStartMs = selected ? selected.startMs : startMs;
  const stageOpen = opts.nowMs >= stageStartMs;

  // Money first: the decision fits one phone screen. Everything an auditor
  // wants — contract, variant, eligibility matrix, gated status — is in the
  // expandable Details card below, unchanged in content.
  const summary = [
    title(
      `Confirm mint — ${opts.collectionName ?? "unnamed"}`,
      pill(stageOpen ? "live" : "armed", stageOpen ? "OPEN NOW" : "NOT SIGNED"),
    ),
    esc(
      `${stageLabel} stage · ${chain.name} · ` +
        (stageOpen
          ? "open now"
          : `opens in ${formatCoarse(stageStartMs - opts.nowMs)} (${formatInTimezone(stageStartMs, tz)})`),
    ),
    "",
    cardHtml([
      kv("You mint", `${quantity} × ${walletCount} wallet(s) = ${quantity * walletCount} NFT(s)`),
      kv("Mint cost", formatEth(mintCost, symbol)),
      kv("Gas worst case", formatEth(worstCase - mintCost, symbol)),
      `${esc("You pay at most:")} ${bold(formatEth(worstCase, symbol))}`,
      kv(
        "Wallets",
        (selected ? selected.eligibleWallets : wallets)
          .map((w) => `W${w.index} ${shortAddress(w.address)}`)
          .join(", ") || "none selected",
      ),
      ...(plan.supply.maxSupply !== null && plan.supply.totalSupply !== null
        ? [
            kv(
              "Supply left",
              `${plan.supply.maxSupply > plan.supply.totalSupply ? plan.supply.maxSupply - plan.supply.totalSupply : 0n} / ${plan.supply.maxSupply} ${progressBar(Number(plan.supply.maxSupply - plan.supply.totalSupply), Number(plan.supply.maxSupply))}`,
            ),
          ]
        : []),
    ]),
  ];

  const lines: string[] = [
    `${esc("collection:")} ${esc(opts.collectionName ?? "unnamed")}`,
    `${esc("chain:")}      ${esc(chain.name)} ${esc(`(id ${chain.chainId})`)}`,
    `${esc("contract:")}   ${code(plan.nftContract)}`,
    `${esc("variant:")}    ${esc(plan.variant === "v1-singleton" ? "SeaDrop v1 singleton" : "SeaDrop v2 (config on token)")}`,
    "",
    `${esc(opts.selectedGatedStage ? "public price:" : "price:")}      ${esc(formatEth(plan.drop.mintPrice, symbol))} ${esc(`× ${quantity}`)}`,
    `${esc(opts.selectedGatedStage ? "public per wallet:" : "per wallet:")} ${bold(formatEth(perWallet, symbol))}`,
    `${esc(opts.selectedGatedStage ? "public cap:" : "cap:")}        ${esc(plan.drop.maxTotalMintableByWallet > 0 ? `${plan.drop.maxTotalMintableByWallet} per wallet` : "unlimited")}`,
  ];

  if (plan.supply.maxSupply !== null && plan.supply.totalSupply !== null) {
    lines.push(
      `${esc("supply:")}     ${esc(`${plan.supply.totalSupply} / ${plan.supply.maxSupply} minted`)}`,
    );
  }

  lines.push(
    "",
    `${esc(opts.selectedGatedStage ? "public stage:" : "stage:")}      ${esc(open ? "open now" : `opens in ${formatCoarse(startMs - opts.nowMs)}`)}`,
    `${esc(opts.selectedGatedStage ? "public window:" : "window:")}     ${esc(`${fmtShort(startMs, tz)} → ${plan.drop.endTime > 0 ? fmtShort(plan.drop.endTime * 1000, tz) : "no end"}`)}`,
    `${esc("fire mode:")}  ${esc(opts.fireMode)}`,
    "",
    `${esc("gas ceiling:")} ${esc(`${weiToGwei(opts.maxFeeWei).toFixed(4)} gwei`)} ${esc("(a maximum, not a payment)")}`,
    `${esc("wallets:")}    ${esc(`${wallets.length} — ${wallets.map((w) => shortAddress(w.address)).join(", ")}`)}`,
    "",
    `${esc(opts.selectedGatedStage ? "public mint cost:" : "mint cost:")}  ${bold(formatEth(total, symbol))}`,
    `${esc(opts.selectedGatedStage ? "public worst case:" : "worst case:")} ${esc(formatEth(total + worstGas, symbol))} ${esc("if every ceiling is fully used")}`,
  );

  const next = actionableStage(opts.stages, opts.nowMs);
  if (!opts.selectedGatedStage && next && next.status === "upcoming") {
    lines.push("", bold(`Time until public start: ${formatClock(next.countdownMs)}`));
  }

  const eligibility = opts.eligibility ?? [];
  const matrixWallets = opts.allWallets ?? wallets;
  const scheduledRows = opts.stages.rows.filter((row) => row.kind !== "public");
  if (scheduledRows.length > 0) {
    lines.push("", bold("MINT STAGE ELIGIBILITY"));
    for (const stage of opts.stages.rows) {
      if (stage.kind === "public") {
        lines.push(esc(`${stage.label} — ✅ Open to all wallets`));
        continue;
      }

      const joined = stage.stageUuid
        ? eligibility.filter((result) => result.stageUuid === stage.stageUuid)
        : [];
      if (joined.length === 0) {
        lines.push(esc(`${stage.label} — ❔ Unknown (no verifiable stage UUID or eligibility result)`));
        continue;
      }

      for (const wallet of matrixWallets) {
        const result = joined.find(
          (candidate) => candidate.address.toLowerCase() === wallet.address.toLowerCase(),
        );
        if (!result) {
          lines.push(
            esc(`${stage.label} — W${wallet.index} ${shortAddress(wallet.address)} ❔ Unknown`),
          );
          continue;
        }
        const terms = [
          result.stagePriceWei === null || result.stagePriceWei === undefined
            ? null
            : `price ${formatEth(result.stagePriceWei, opts.chain.nativeSymbol)}`,
          result.stageMaxMintable === null || result.stageMaxMintable === undefined
            ? null
            : `wallet limit ${result.stageMaxMintable}`,
          result.stageMaxMintablePerToken === null || result.stageMaxMintablePerToken === undefined
            ? null
            : `per-token limit ${result.stageMaxMintablePerToken}`,
        ].filter((term): term is string => term !== null);
        const unknownReason = result.state === "unknown" ? ` — ${result.detail}` : "";
        const teamNotice =
          stage.kind === "team" ? " · collection-wallet-only; the bot cannot mint team reserve" : "";
        lines.push(
          esc(
            `${stage.label} — W${wallet.index} ${shortAddress(wallet.address)} ${eligibilityIcon(result.state)} ${eligibilityLabel(result.state, result.mechanism)}${terms.length > 0 ? ` · ${terms.join(" · ")}` : ""}${unknownReason}${teamNotice}`,
          ),
        );
      }
    }

    if (opts.selectedGatedStage) {
      const selected = opts.selectedGatedStage;
      const opens = selected.startMs <= opts.nowMs
        ? "open now"
        : `opens in ${formatClock(selected.startMs - opts.nowMs)}`;
      const selectedTotal = selected.walletTerms.reduce(
        (sum, term) => sum + term.priceWei * BigInt(quantity),
        0n,
      );
      const selectedGas = opts.gasLimit * opts.maxFeeWei * BigInt(selected.eligibleWallets.length);
      lines.push(
        "",
        bold(`READY TO MINT: ${selected.label}`),
        esc(`eligible wallets: ${selected.eligibleWallets.map((wallet) => `W${wallet.index} ${shortAddress(wallet.address)}`).join(", ")}`),
        ...selected.walletTerms.map((term) =>
          esc(`W${term.wallet.index} stage price: ${formatEth(term.priceWei, symbol)} × ${quantity}${term.maxMintable === null ? " · no stated wallet cap" : ` · wallet limit ${term.maxMintable}`}${term.maxMintablePerToken === null ? "" : ` · per-token limit ${term.maxMintablePerToken}`}`),
        ),
        esc(`stage window: ${fmtShort(selected.startMs, tz)} → ${fmtShort(selected.endMs, tz)}`),
        esc(`selected-stage mint cost: ${formatEth(selectedTotal, symbol)}`),
        esc(`selected-stage worst case: ${formatEth(selectedTotal + selectedGas, symbol)} if every gas ceiling is fully used`),
        esc(`selected-stage timing: ${opens}`),
        esc("The public-stage figures above are reference figures only. The signed quote, allowance, price ceiling and wallet balance are rechecked before any broadcast."),
      );
    } else if (opts.allowlistMinting === false) {
      lines.push(
        "",
        bold("GATED MINT STATUS"),
        esc("Automatic GTD/allowlist/FCFS minting is disabled. Set ALLOWLIST_MINTING=1 to enable it."),
      );
    } else {
      const reason = opts.stages.apiNotice
        ? `OpenSea schedule unavailable: ${opts.stages.apiNotice}`
        : scheduledRows.length === 0
          ? "OpenSea did not return any identifiable GTD/allowlist/FCFS stages."
          : "No loaded wallet has a verified eligible result with a known stage price and sufficient allowance.";
      lines.push(
        "",
        bold("GATED MINT STATUS"),
        esc(reason),
        esc("The Public mint buttons below target only the public SeaDrop stage; they do not fire FCFS or GTD."),
      );
    }
  } else {
    lines.push(
      "",
      bold("GATED MINT STATUS"),
      esc(opts.stages.apiNotice ?? "No GTD/allowlist/FCFS stages were returned by OpenSea."),
      esc("Only the explicitly labelled Public mint actions below target the public SeaDrop stage."),
    );
  }

  return [
    ...summary,
    "",
    details("Details — contract, eligibility, gated status", lines),
    "",
    esc("Nothing has been signed. The green Arm button is the point of no return."),
  ].join("\n");
}

function fmtShort(ms: number, timezone: string = DEFAULT_TIMEZONE): string {
  return formatInTimezone(ms, timezone);
}

/** The "updated at" footer required on every refreshable panel. */
export function updatedFooter(
  nowMs: number,
  chainHead = true,
  timezone: string = DEFAULT_TIMEZONE,
): string {
  return esc(
    `updated ${formatClockInTimezone(nowMs, timezone)} (${chainHead ? "chain head time" : "local time"})`,
  );
}
