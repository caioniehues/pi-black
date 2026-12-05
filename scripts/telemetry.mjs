#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
let hours = 24;
let asJson = false;
for (let i = 0; i < args.length; i++) {
	if (args[i] === "--hours" && args[i + 1]) {
		const parsed = Number(args[++i]);
		if (Number.isFinite(parsed) && parsed > 0) hours = parsed;
	} else if (args[i] === "--json") {
		asJson = true;
	}
}

const agentDir =
	process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
const statsPath =
	process.env.PI_BLACK_STATS_PATH?.trim() ||
	join(agentDir, "cache", "pi-black", "stats.json");
const eventsPath =
	process.env.PI_BLACK_EVENTS_PATH?.trim() ||
	join(agentDir, "cache", "pi-black", "events.jsonl");

const stats = existsSync(statsPath)
	? JSON.parse(readFileSync(statsPath, "utf8"))
	: { version: 1, days: {} };

const cutoff = Date.now() - hours * 3600_000;
const events = [];
if (existsSync(eventsPath)) {
	for (const line of readFileSync(eventsPath, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const ev = JSON.parse(line);
			if (ev.v === 1 && typeof ev.ts === "number" && ev.ts >= cutoff) {
				events.push(ev);
			}
		} catch {
			// Skip malformed lines.
		}
	}
}

if (asJson) {
	console.log(JSON.stringify({ stats, hours, events }, null, 2));
	process.exit(0);
}

console.log(`=== Pi Black Telemetry (last ${hours}h) ===`);
const days = Object.entries(stats.days || {}).sort(([a], [b]) => a.localeCompare(b));
if (days.length === 0) {
	console.log("No daily stats recorded yet.");
} else {
	console.log("\nDaily ledger:");
	for (const [day, b] of days.slice(-7)) {
		const writeTotal = (b.cacheWrite5mTokens || 0) + (b.cacheWrite1hTokens || 0);
		const rawPrompt = (b.inputTokens || 0) + (b.cacheReadTokens || 0) + writeTotal;
		const hitPct =
			rawPrompt > 0
				? `${(((b.cacheReadTokens || 0) / rawPrompt) * 100).toFixed(1)}%`
				: "n/a";
		const misses = Object.entries(b.missForensics || {})
			.filter(([, n]) => n > 0)
			.map(([k, n]) => `${k}=${n}`)
			.join(", ");
		const pbm =
			(b.prefixBindingMismatches || 0) > 0
				? ` · pbm=${b.prefixBindingMismatches}(${b.thinkingBlocksDropped || 0} blk)`
				: "";
		console.log(
			`  ${day}: ${b.requests || 0} req · hit ${hitPct} · cw5m=${(b.cacheWrite5mTokens || 0).toLocaleString()} · saved=${(b.tokensSaved || 0).toLocaleString()}${pbm}${misses ? ` · misses[${misses}]` : ""}`,
		);
	}
}

console.log(`\nEvents in last ${hours}h (${eventsPath}): ${events.length}`);
if (events.length > 0) {
	const byKind = {};
	for (const ev of events) {
		const key = ev.kind === "cache_miss" ? `cache_miss:${ev.reason || "unknown"}` : ev.kind;
		byKind[key] = (byKind[key] || 0) + 1;
	}
	for (const [k, n] of Object.entries(byKind).sort((a, b) => b[1] - a[1])) {
		console.log(`  ${k}: ${n}`);
	}
	console.log("\nLatest 10 events:");
	for (const ev of events.slice(-10)) {
		const ts = new Date(ev.ts).toISOString();
		const parts = [ev.kind];
		if (ev.reason) parts.push(`reason=${ev.reason}`);
		if (ev.droppedThinking) parts.push(`dropped=${ev.droppedThinking}`);
		if (ev.earliestMessageIndex !== undefined) parts.push(`fromMsg=${ev.earliestMessageIndex}`);
		if (ev.driftedFields?.length) parts.push(`fields=${ev.driftedFields.join(",")}`);
		if (ev.cacheWrite) parts.push(`cw=${ev.cacheWrite.toLocaleString()}`);
		if (ev.detail) parts.push(`(${ev.detail})`);
		console.log(`  ${ts} | ${parts.join(" · ")}`);
	}
}
