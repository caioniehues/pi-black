import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { CacheMissReason } from "./telemetry.ts";
import { isDisabledFlag } from "./utils.ts";

export interface DailyStatsBucket {
	requests: number;
	inputTokens: number;
	cacheReadTokens: number;
	cacheWrite5mTokens: number;
	cacheWrite1hTokens: number;
	tokensSaved: number;
	missForensics: Record<CacheMissReason, number>;
}

export interface PersistentStatsLedger {
	version: 1;
	days: Record<string, DailyStatsBucket>;
}

export interface StatsDelta {
	requests?: number;
	inputTokens?: number;
	cacheReadTokens?: number;
	cacheWrite5mTokens?: number;
	cacheWrite1hTokens?: number;
	tokensSaved?: number;
	missReason?: CacheMissReason;
}

const MAX_RETAINED_DAYS = 90;

function emptyBucket(): DailyStatsBucket {
	return {
		requests: 0,
		inputTokens: 0,
		cacheReadTokens: 0,
		cacheWrite5mTokens: 0,
		cacheWrite1hTokens: 0,
		tokensSaved: 0,
		missForensics: {
			"ttl-expired": 0,
			"prefix-drift": 0,
			"mcp-tools-changed": 0,
			compaction: 0,
			"server-evicted": 0,
		},
	};
}

export function resolvePersistStatsEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return !isDisabledFlag(env.PI_BLACK_PERSIST_STATS);
}

export function defaultStatsPath(
	env: NodeJS.ProcessEnv = process.env,
): string {
	const custom = env.PI_BLACK_STATS_PATH?.trim();
	if (custom) return custom;
	const agentDir = env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	return join(agentDir, "cache", "pi-black", "stats.json");
}

function isoDateKey(now = Date.now()): string {
	return new Date(now).toISOString().slice(0, 10);
}

export function readStatsLedger(filePath: string): PersistentStatsLedger {
	try {
		if (!existsSync(filePath)) return { version: 1, days: {} };
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
			version?: unknown;
			days?: Record<string, Partial<DailyStatsBucket>>;
		};
		if (parsed?.version !== 1 || !parsed.days || typeof parsed.days !== "object") {
			return { version: 1, days: {} };
		}
		const days: Record<string, DailyStatsBucket> = {};
		for (const [day, raw] of Object.entries(parsed.days)) {
			if (!/^\d{4}-\d{2}-\d{2}$/u.test(day) || !raw) continue;
			days[day] = {
				requests: Number(raw.requests) || 0,
				inputTokens: Number(raw.inputTokens) || 0,
				cacheReadTokens: Number(raw.cacheReadTokens) || 0,
				cacheWrite5mTokens: Number(raw.cacheWrite5mTokens) || 0,
				cacheWrite1hTokens: Number(raw.cacheWrite1hTokens) || 0,
				tokensSaved: Number(raw.tokensSaved) || 0,
				missForensics: {
					"ttl-expired": Number(raw.missForensics?.["ttl-expired"]) || 0,
					"prefix-drift": Number(raw.missForensics?.["prefix-drift"]) || 0,
					"mcp-tools-changed":
						Number(raw.missForensics?.["mcp-tools-changed"]) || 0,
					compaction: Number(raw.missForensics?.compaction) || 0,
					"server-evicted": Number(raw.missForensics?.["server-evicted"]) || 0,
				},
			};
		}
		return { version: 1, days };
	} catch {
		return { version: 1, days: {} };
	}
}

/**
 * Atomically merges an anonymous numeric stats delta into the cross-session
 * ledger on disk. Never writes prompts, tokens, identifiers, or paths.
 */
// shortcut: unlocked read-modify-write can drop a delta if two Pi processes end a turn in the same ms; switch to append-only JSONL if exact multi-terminal totals are needed
export function recordStatsLedgerDelta(
	filePath: string,
	delta: StatsDelta,
	now = Date.now(),
): PersistentStatsLedger {
	const ledger = readStatsLedger(filePath);
	const day = isoDateKey(now);
	const bucket = ledger.days[day] ?? emptyBucket();
	bucket.requests += delta.requests ?? 0;
	bucket.inputTokens += delta.inputTokens ?? 0;
	bucket.cacheReadTokens += delta.cacheReadTokens ?? 0;
	bucket.cacheWrite5mTokens += delta.cacheWrite5mTokens ?? 0;
	bucket.cacheWrite1hTokens += delta.cacheWrite1hTokens ?? 0;
	bucket.tokensSaved += delta.tokensSaved ?? 0;
	if (delta.missReason) {
		bucket.missForensics[delta.missReason]++;
	}
	ledger.days[day] = bucket;

	// Prune buckets older than MAX_RETAINED_DAYS.
	const sortedDays = Object.keys(ledger.days).sort();
	if (sortedDays.length > MAX_RETAINED_DAYS) {
		for (const stale of sortedDays.slice(0, sortedDays.length - MAX_RETAINED_DAYS)) {
			delete ledger.days[stale];
		}
	}

	try {
		mkdirSync(dirname(filePath), { recursive: true });
		const tmp = `${filePath}.${process.pid}.${now}.tmp`;
		writeFileSync(tmp, JSON.stringify(ledger, null, 2), "utf8");
		renameSync(tmp, filePath);
	} catch {
		// Best-effort telemetry persistence; never break a Pi turn.
	}
	return ledger;
}

function aggregateBuckets(buckets: readonly DailyStatsBucket[]): DailyStatsBucket {
	const total = emptyBucket();
	for (const b of buckets) {
		total.requests += b.requests;
		total.inputTokens += b.inputTokens;
		total.cacheReadTokens += b.cacheReadTokens;
		total.cacheWrite5mTokens += b.cacheWrite5mTokens;
		total.cacheWrite1hTokens += b.cacheWrite1hTokens;
		total.tokensSaved += b.tokensSaved;
		total.missForensics["ttl-expired"] += b.missForensics["ttl-expired"];
		total.missForensics["prefix-drift"] += b.missForensics["prefix-drift"];
		total.missForensics["mcp-tools-changed"] +=
			b.missForensics["mcp-tools-changed"];
		total.missForensics.compaction += b.missForensics.compaction;
		total.missForensics["server-evicted"] += b.missForensics["server-evicted"];
	}
	return total;
}

function summarizeBucket(label: string, b: DailyStatsBucket): string {
	const writeTotal = b.cacheWrite5mTokens + b.cacheWrite1hTokens;
	const rawPrompt = b.inputTokens + b.cacheReadTokens + writeTotal;
	if (rawPrompt <= 0 && b.requests <= 0) {
		return `  ${label}: no recorded requests yet`;
	}
	const hitPct =
		rawPrompt > 0 ? `${((b.cacheReadTokens / rawPrompt) * 100).toFixed(1)}%` : "n/a";
	const effUnits =
		b.inputTokens * 1.0 +
		b.cacheReadTokens * 0.1 +
		b.cacheWrite5mTokens * 1.25 +
		b.cacheWrite1hTokens * 2.0;
	const mileage = effUnits > 0 ? `${(rawPrompt / effUnits).toFixed(1)}x` : "1.0x";
	const misses = (
		Object.entries(b.missForensics) as Array<[CacheMissReason, number]>
	)
		.filter(([, n]) => n > 0)
		.map(([k, n]) => `${k}=${n}`)
		.join(", ");
	return [
		`  ${label}: ${b.requests.toLocaleString()} req · cache hit ${hitPct} · ${mileage} mileage · ~${b.tokensSaved.toLocaleString()} tok saved`,
		...(rawPrompt > 0
			? [
					`    tiers: read ${b.cacheReadTokens.toLocaleString()} · 5m-write ${b.cacheWrite5mTokens.toLocaleString()} · 1h-write ${b.cacheWrite1hTokens.toLocaleString()} · input ${b.inputTokens.toLocaleString()}`,
				]
			: []),
		...(misses ? [`    misses: ${misses}`] : []),
	].join("\n");
}

export function formatStatsLedger(
	ledger: PersistentStatsLedger,
	now = Date.now(),
): string {
	const cutoff7d = isoDateKey(now - 6 * 24 * 3600_000);
	const allBuckets: DailyStatsBucket[] = [];
	const sevenDayBuckets: DailyStatsBucket[] = [];

	for (const [day, bucket] of Object.entries(ledger.days)) {
		allBuckets.push(bucket);
		if (day >= cutoff7d) sevenDayBuckets.push(bucket);
	}

	const sevenDay = aggregateBuckets(sevenDayBuckets);
	const allTime = aggregateBuckets(allBuckets);
	const dayCount = Object.keys(ledger.days).length;

	return [
		`Pi Black Cross-Session Quota Ledger (${dayCount} day(s) recorded):`,
		summarizeBucket("Last 7d ", sevenDay),
		summarizeBucket("All-time", allTime),
	].join("\n");
}
