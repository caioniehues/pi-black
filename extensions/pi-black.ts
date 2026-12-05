import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { type ExtensionAPI, VERSION } from "@earendil-works/pi-coding-agent";
import { wrapAnthropicProvider } from "../src/anthropic-provider.ts";
import { resolveAutoTtlThreshold } from "../src/cache-optimizer.ts";
import {
	applyCacheTtlStatus,
	CACHE_TTL_ENTRY_TYPE,
	type CacheTtl,
	type CacheTtlController,
	currentCacheTtl,
	nextCacheTtlCycle,
	registerCacheTtl,
	setCacheTtl,
} from "../src/cache-ttl.ts";
import {
	createIdentityResolver,
	readServerCompactionState,
	resolveClaudeCodeEntrypoint,
	resolveClaudeCodeVersion,
	resolveContextManagementMode,
	SERVER_COMPACTION_ENTRY_TYPE,
	sharedCompactionStore,
	sharedFilesOffloader,
} from "../src/claude-code-protocol.ts";
import { FILES_API_ENTRY_TYPE, readFilesApiState } from "../src/files-api.ts";
import {
	isSupportedPiVersion,
	MINIMUM_SUPPORTED_PI_VERSION,
} from "../src/compatibility.ts";
import {
	registerMicrocompact,
	resolveMicrocompactEnabled,
	resolveToolHygieneEnabled,
} from "../src/microcompact.ts";
import {
	loadPrefixCacheConfig,
	registerAnthropicPrefixCacheCompaction,
} from "../src/prefix-cache.ts";
import {
	PREFIX_STABILIZER_ENTRY_TYPE,
	PrefixStabilizer,
	readPrefixStabilizerState,
} from "../src/prefix-stabilizer.ts";
import {
	applySavedSettingsToEnv,
	formatSettingsSummary,
	formatSettingValue,
	resetSavedSettings,
	runInteractiveSettingsMenu,
	updateSavedSetting,
} from "../src/settings.ts";
import {
	appendTelemetryEvent,
	defaultEventsPath,
	defaultStatsPath,
	formatStatsLedger,
	formatTelemetryEventsSummary,
	readStatsLedger,
	readTelemetryEvents,
	recordStatsLedgerDelta,
	resolvePersistStatsEnabled,
} from "../src/stats-ledger.ts";
import {
	PiBlackTelemetry,
	readWarmthState,
	WARMTH_ENTRY_TYPE,
} from "../src/telemetry.ts";
import {
	registerThinkingBinding,
	resolveThinkingBindingEnabled,
} from "../src/thinking-binding.ts";
import { isDisabledFlag, isNonOAuthAnthropicContext } from "../src/utils.ts";

const TELEMETRY_STATUS_KEY = "pi-black-telemetry";
const CACHE_WARM_SUPPRESS_REMAINING_MS = 10 * 60 * 1000;
const CACHE_WARM_QUOTA_STOP_THRESHOLD = 0.85;
const DEFAULT_MAX_IDLE_WARM_PINGS = 3;

function resolveMaxIdleWarmPings(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env.PI_BLACK_MAX_IDLE_WARM_PINGS?.trim().toLowerCase();
	if (!raw) return DEFAULT_MAX_IDLE_WARM_PINGS;
	if (raw === "0" || raw === "off" || raw === "false" || raw === "none") {
		return 0;
	}
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0
		? Math.floor(parsed)
		: DEFAULT_MAX_IDLE_WARM_PINGS;
}

function isFlagEnabled(
	value: string | undefined,
	defaultValue = true,
): boolean {
	if (value === undefined) return defaultValue;
	return !isDisabledFlag(value);
}

export default function piBlack(pi: ExtensionAPI): void {
	if (!isSupportedPiVersion(VERSION)) {
		throw new Error(
			`Pi Black requires Pi ${MINIMUM_SUPPORTED_PI_VERSION} or newer; running Pi is ${VERSION}`,
		);
	}
	const anthropic = builtinProviders().find(
		(provider) => provider.id === "anthropic",
	);
	if (!anthropic)
		throw new Error("Pi Black could not load Pi's built-in Anthropic provider");

	const identityResolver = createIdentityResolver();
	const telemetry = new PiBlackTelemetry();
	const stabilizer = new PrefixStabilizer();
	applySavedSettingsToEnv();
	pi.registerProvider(
		wrapAnthropicProvider(anthropic, identityResolver, telemetry, stabilizer),
	);

	let microcompactController: ReturnType<typeof registerMicrocompact> | undefined;
	let cacheTtlController: CacheTtlController | undefined;
	let consecutiveIdleWarmPings = 0;

	if (typeof pi.on === "function") {
		registerAnthropicPrefixCacheCompaction(pi);
		registerThinkingBinding(pi, telemetry, process.env, stabilizer);
		cacheTtlController = registerCacheTtl(pi);
		microcompactController = registerMicrocompact(pi, telemetry);

		// Coordinate with Pi's built-in CacheWarmer:
		// 1) Stop redundant 5m pings when our hybrid auto/1h TTL already keeps the
		//    conversation warm for >10 more minutes.
		// 2) Stop speculative idle warming when 5h quota utilization is >= 85%.
		// 3) Cap consecutive unattended warm pings when user is AFK.
		pi.on("cache_warming_decision", (event, ctx) => {
			if (event.action !== "warm") return;
			if (isNonOAuthAnthropicContext(ctx)) return;
			const rateLimits = telemetry.getRateLimits();
			if (
				rateLimits?.fiveHourUtilization !== undefined &&
				rateLimits.fiveHourUtilization >= CACHE_WARM_QUOTA_STOP_THRESHOLD
			) {
				telemetry.recordCacheWarmSuppressed();
				return { action: "stop" as const };
			}
			const sessionId = ctx?.sessionManager?.getSessionId?.();
			const warmth = telemetry.getSessionWarmth(sessionId);
			if (warmth.lastResponseAt !== undefined) {
				const remaining =
					warmth.lastCacheTtlMs - (Date.now() - warmth.lastResponseAt);
				if (remaining > CACHE_WARM_SUPPRESS_REMAINING_MS) {
					telemetry.recordCacheWarmSuppressed();
					return { action: "stop" as const };
				}
			}
			const maxIdlePings = resolveMaxIdleWarmPings();
			if (maxIdlePings > 0 && consecutiveIdleWarmPings >= maxIdlePings) {
				telemetry.recordCacheWarmSuppressed();
				return { action: "stop" as const };
			}
			consecutiveIdleWarmPings++;
			return undefined;
		});

		pi.on("turn_start", () => {
			consecutiveIdleWarmPings = 0;
		});

		pi.on("agent_start", () => {
			consecutiveIdleWarmPings = 0;
		});

		pi.on("mcp_servers_change", () => {
			telemetry.recordMcpToolsChanged();
		});

		pi.on("session_start", (_event, ctx) => {
			consecutiveIdleWarmPings = 0;
			const sessionId = ctx.sessionManager.getSessionId();
			telemetry.setSessionHeadless(sessionId, !ctx.hasUI);
			const branch =
				typeof ctx.sessionManager.getBranch === "function"
					? ctx.sessionManager.getBranch()
					: [];
			telemetry.restoreWarmth(sessionId, readWarmthState(branch));
			stabilizer.restoreState(sessionId, readPrefixStabilizerState(branch));
			sharedFilesOffloader.restoreState(sessionId, readFilesApiState(branch));
			sharedCompactionStore.restoreState(
				sessionId,
				readServerCompactionState(branch),
			);
		});

		pi.on("session_compact", (_event, ctx) => {
			const sid = ctx.sessionManager.getSessionId();
			telemetry.recordCompaction(sid);
			stabilizer.reset(sid);
			sharedCompactionStore.reset(sid);
		});

		pi.on("session_tree", (_event, ctx) => {
			consecutiveIdleWarmPings = 0;
			const sessionId = ctx.sessionManager.getSessionId();
			const branch =
				typeof ctx.sessionManager.getBranch === "function"
					? ctx.sessionManager.getBranch()
					: [];
			telemetry.resetBranchState(sessionId, readWarmthState(branch));
			const restoredFiles = readFilesApiState(branch);
			if (restoredFiles) {
				sharedFilesOffloader.restoreState(sessionId, restoredFiles);
			} else {
				sharedFilesOffloader.reset(sessionId);
			}
			const restoredCompaction = readServerCompactionState(branch);
			if (restoredCompaction) {
				sharedCompactionStore.restoreState(sessionId, restoredCompaction);
			} else {
				sharedCompactionStore.reset(sessionId);
			}
			const restored = readPrefixStabilizerState(branch);
			if (restored) {
				stabilizer.restoreState(sessionId, restored);
			} else {
				stabilizer.reset(sessionId);
			}
		});

		pi.on("turn_end", (event, ctx) => {
			if (isNonOAuthAnthropicContext(ctx)) return;
			const message = (
				event as {
					message?: {
						model?: string;
						usage?: {
							input?: number;
							cacheRead?: number;
							cacheWrite?: number;
							cacheWrite1h?: number;
						};
					};
				}
			).message;
			const sessionId = ctx?.sessionManager?.getSessionId?.();
			const miss = message?.usage
				? telemetry.recordUsage(message.usage, Date.now(), sessionId)
				: undefined;

			// Persist warmth stamp, prefix-stabilizer, Files API, and server-compaction
			// state into the session branch so /reload, /tree, /fork, and `pi -c` stay cache-aligned.
			if (sessionId && typeof pi.appendEntry === "function") {
				const warmth = telemetry.buildWarmthState(sessionId);
				if (warmth) pi.appendEntry(WARMTH_ENTRY_TYPE, warmth);
				const dirtyStabilizer = stabilizer.consumeDirtyState(sessionId);
				if (dirtyStabilizer) {
					pi.appendEntry(PREFIX_STABILIZER_ENTRY_TYPE, dirtyStabilizer);
				}
				const dirtyFiles = sharedFilesOffloader.consumeDirtyState(sessionId);
				if (dirtyFiles) {
					pi.appendEntry(FILES_API_ENTRY_TYPE, dirtyFiles);
				}
				const dirtyCompaction =
					sharedCompactionStore.consumeDirtyState(sessionId);
				if (dirtyCompaction) {
					pi.appendEntry(SERVER_COMPACTION_ENTRY_TYPE, dirtyCompaction);
				}
			}

			// Persist anonymous aggregate counters & anomaly events to cross-session ledger.
			const now = Date.now();
			const pendingMismatch = telemetry.consumePendingPrefixMismatch(sessionId);
			const drift = telemetry.consumePendingDriftAlert(sessionId);
			if (message?.usage && resolvePersistStatsEnabled()) {
				const cacheWrite = message.usage.cacheWrite ?? 0;
				const cacheWrite1h = Math.min(
					cacheWrite,
					Math.max(0, message.usage.cacheWrite1h ?? 0),
				);
				recordStatsLedgerDelta(
					defaultStatsPath(),
					{
						requests: 1,
						inputTokens: message.usage.input ?? 0,
						cacheReadTokens: message.usage.cacheRead ?? 0,
						cacheWrite5mTokens: Math.max(0, cacheWrite - cacheWrite1h),
						cacheWrite1hTokens: cacheWrite1h,
						tokensSaved: telemetry.consumePendingSavedTokensForLedger(),
						...(pendingMismatch
							? {
									prefixBindingMismatches: 1,
									thinkingBlocksDropped: pendingMismatch.count,
								}
							: {}),
						...(miss ? { missReason: miss.reason } : {}),
					},
					now,
				);
				const eventsPath = defaultEventsPath();
				if (miss) {
					appendTelemetryEvent(eventsPath, {
						v: 1,
						ts: now,
						kind: "cache_miss",
						reason: miss.reason,
						cacheRead: message.usage.cacheRead ?? 0,
						cacheWrite,
						input: message.usage.input ?? 0,
						...(miss.detail ? { detail: miss.detail } : {}),
					});
				}
				if (pendingMismatch) {
					appendTelemetryEvent(eventsPath, {
						v: 1,
						ts: now,
						kind: "prefix_binding_mismatch",
						droppedThinking: pendingMismatch.count,
						...(pendingMismatch.earliestMessageIndex !== undefined
							? { earliestMessageIndex: pendingMismatch.earliestMessageIndex }
							: {}),
						cacheRead: message.usage.cacheRead ?? 0,
						cacheWrite,
					});
				}
				if (drift && miss?.reason !== "prefix-drift") {
					appendTelemetryEvent(eventsPath, {
						v: 1,
						ts: now,
						kind: "prefix_drift",
						driftedFields: drift.driftedFields,
						cacheWrite,
					});
				}
			}

			if (
				ctx?.hasUI &&
				typeof ctx.ui?.setStatus === "function" &&
				isFlagEnabled(process.env.PI_BLACK_FOOTER_STATUS, true)
			) {
				ctx.ui.setStatus(
					TELEMETRY_STATUS_KEY,
					telemetry.formatFooterStatus(currentCacheTtl(), now, sessionId),
				);
			}

			if (
				drift &&
				ctx?.hasUI &&
				typeof ctx.ui?.notify === "function" &&
				isFlagEnabled(process.env.PI_BLACK_DRIFT_ALERTS, true)
			) {
				const extraWrite = message?.usage?.cacheWrite ?? 0;
				const costNote =
					extraWrite > 0
						? ` (+${extraWrite.toLocaleString()} cache write tok)`
						: "";
				ctx.ui.notify(
					`Pi Black prefix drift on turn ${drift.turn}: ${drift.driftedFields.join(", ")}${costNote}`,
					"warning",
				);
			}

			if (
				sessionId &&
				ctx?.hasUI &&
				typeof ctx.ui?.notify === "function"
			) {
				const haikuWarning = telemetry.checkHaikuPricingCliff(
					sessionId,
					message?.model ?? ctx.model?.id,
					telemetry.observedCachedTokens(sessionId),
				);
				if (haikuWarning) {
					ctx.ui.notify(haikuWarning, "warning");
				}
			}
		});

		pi.on("session_shutdown", (_event, ctx) => {
			const sessionId = ctx.sessionManager.getSessionId();
			telemetry.clearSession(sessionId);
			stabilizer.reset(sessionId);
			sharedFilesOffloader.reset(sessionId);
			sharedCompactionStore.reset(sessionId);
			if (ctx?.hasUI && typeof ctx.ui?.setStatus === "function") {
				ctx.ui.setStatus(TELEMETRY_STATUS_KEY, undefined);
			}
		});
	}

	if (typeof pi.registerCommand === "function") {
		pi.registerCommand("pi-black", {
			description:
				"Pi Black status & controls: /pi-black [settings | audit | stats | ttl [auto|5m|1h] | microcompact]",
			handler: async (args, ctx) => {
				const parts = (args ?? "").trim().split(/\s+/).filter(Boolean);
				const sub = parts[0]?.toLowerCase();

				if (sub === "settings" || sub === "config") {
					const action = parts[1]?.toLowerCase();
					if (!action) {
						await runInteractiveSettingsMenu(ctx.ui);
						cacheTtlController?.syncBaseline();
						telemetry.clearSticky1h(ctx.sessionManager?.getSessionId?.());
						applyCacheTtlStatus(ctx);
						if (
							ctx?.hasUI &&
							typeof ctx.ui?.setStatus === "function" &&
							!isFlagEnabled(process.env.PI_BLACK_FOOTER_STATUS, true)
						) {
							ctx.ui.setStatus(TELEMETRY_STATUS_KEY, undefined);
						}
						return;
					}
					if (action === "show" || action === "list") {
						ctx.ui.notify(formatSettingsSummary(), "info");
						return;
					}
					if (action === "reset") {
						const res = resetSavedSettings(parts[2]);
						if (!res.ok) {
							ctx.ui.notify(res.error, "error");
							return;
						}
						if (!parts[2] || res.resetKeys.includes("cacheTtl")) {
							cacheTtlController?.syncBaseline();
							telemetry.clearSticky1h(ctx.sessionManager?.getSessionId?.());
						}
						applyCacheTtlStatus(ctx);
						ctx.ui.notify(
							parts[2]
								? `Pi Black: reset ${res.resetKeys[0]} to default.`
								: "Pi Black: reset all settings to defaults.",
							"info",
						);
						return;
					}
					if (parts.length < 3) {
						ctx.ui.notify(
							"Usage: /pi-black settings [show | reset [key] | <key> <value>]",
							"error",
						);
						return;
					}
					const res = updateSavedSetting(parts[1], parts.slice(2).join(" "));
					if (!res.ok) {
						ctx.ui.notify(res.error, "error");
						return;
					}
					if (res.spec.key === "cacheTtl") {
						cacheTtlController?.syncBaseline();
						telemetry.clearSticky1h(ctx.sessionManager?.getSessionId?.());
					}
					applyCacheTtlStatus(ctx);
					if (
						res.spec.key === "footerStatus" &&
						res.value === false &&
						ctx?.hasUI &&
						typeof ctx.ui?.setStatus === "function"
					) {
						ctx.ui.setStatus(TELEMETRY_STATUS_KEY, undefined);
					}
					ctx.ui.notify(
						`Pi Black: set ${res.spec.key} = ${formatSettingValue(res.value)} (saved).`,
						"info",
					);
					return;
				}

				if (sub === "audit") {
					ctx.ui.notify(telemetry.formatAudit(), "info");
					return;
				}

				if (sub === "stats") {
					const ledgerText = formatStatsLedger(
						readStatsLedger(defaultStatsPath()),
					);
					const recentEvents = readTelemetryEvents(
						defaultEventsPath(),
						Date.now() - 24 * 3600_000,
					);
					const report =
						recentEvents.length > 0
							? `${ledgerText}\n\n${formatTelemetryEventsSummary(recentEvents, "24h")}`
							: ledgerText;
					ctx.ui.notify(report, "info");
					return;
				}

				if (sub === "microcompact") {
					microcompactController?.requestNextTurn();
					ctx.ui.notify(
						"Pi Black: scheduled microcompaction of stale tool results for the next turn.",
						"info",
					);
					return;
				}

				if (sub === "ttl") {
					const requested = parts[1]?.toLowerCase();
					if (
						requested &&
						requested !== "auto" &&
						requested !== "5m" &&
						requested !== "1h"
					) {
						ctx.ui.notify(
							`Unknown TTL "${parts[1]}". Use /pi-black ttl [auto|5m|1h]`,
							"error",
						);
						return;
					}
					const next: CacheTtl =
						(requested as CacheTtl | undefined) ??
						nextCacheTtlCycle(currentCacheTtl());
					setCacheTtl(next);
					telemetry.clearSticky1h(ctx.sessionManager?.getSessionId?.());
					if (typeof pi.appendEntry === "function") {
						pi.appendEntry(CACHE_TTL_ENTRY_TYPE, { ttl: next });
					}
					applyCacheTtlStatus(ctx);
					const description =
						next === "auto"
							? `Anthropic cache TTL: auto (1h on tools+system, messages auto-promote to 1h above ${resolveAutoTtlThreshold().toLocaleString()} tokens)`
							: next === "1h"
								? "Anthropic cache TTL: 1 hour (writes cost 2x base input)"
								: "Anthropic cache TTL: 5 minutes (writes cost 1.25x base input)";
					ctx.ui.notify(description, "info");
					return;
				}

				const identity = await identityResolver();
				const identityMode =
					process.env.CLAUDE_CODE_DEVICE_ID &&
					process.env.CLAUDE_CODE_ACCOUNT_UUID
						? "env"
						: identity
							? "file"
							: "none";
				const pc = loadPrefixCacheConfig(ctx.cwd);
				ctx.ui.notify(
					telemetry.formatStatus({
						version: resolveClaudeCodeVersion(),
						entrypoint: resolveClaudeCodeEntrypoint(),
						identityMode,
						prefixCacheEnabled: pc.enabled,
						contextManagementMode: resolveContextManagementMode(),
						thinkingBindingEnabled: resolveThinkingBindingEnabled(),
						microcompactEnabled: resolveMicrocompactEnabled(),
						toolHygieneEnabled: resolveToolHygieneEnabled(),
						cacheTtl: currentCacheTtl(),
					}),
					"info",
				);
			},
		});
	}
}
