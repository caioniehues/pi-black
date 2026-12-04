#!/usr/bin/env node
/**
 * Offline cache-efficiency & subscription-mileage simulator comparing Stock Pi
 * against Pi Black across a realistic 25-turn coding session:
 * - Noisy ANSI + carriage-return progress-bar test outputs
 * - 3 redundant byte-identical file re-reads
 * - A third-party extension injecting dynamic timestamps into systemPrompt
 * - A /reload shuffling tool array & JSON schema property order
 * - Old browser screenshots sitting in tool_results
 * - A 6-minute coffee break (exceeding 5m TTL)
 * - 5-hour utilization climbing past 85%
 */
import { createHash } from "node:crypto";
import { optimizeAnthropicPayload } from "../src/cache-optimizer.ts";
import {
	applyPersistedMicrocompact,
	microcompactMessages,
	sanitizeToolResultText,
} from "../src/microcompact.ts";
import { PrefixStabilizer } from "../src/prefix-stabilizer.ts";

const tok = (v) => Math.ceil(JSON.stringify(v).length / 4);
const hash = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

function makeBaseTools(shuffled) {
	const tools = [
		{
			name: "Read",
			description: "Read a file from disk".repeat(20),
			input_schema: shuffled
				? { required: ["path"], type: "object", properties: { offset: { type: "number" }, path: { type: "string" } } }
				: { type: "object", properties: { path: { type: "string" }, offset: { type: "number" } }, required: ["path"] },
		},
		{
			name: "Bash",
			description: "Run shell command".repeat(25),
			input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
		},
		{
			name: "Edit",
			description: "Edit a file".repeat(20),
			input_schema: { type: "object", properties: { path: { type: "string" }, target: { type: "string" } }, required: ["path", "target"] },
		},
		{
			name: "Grep",
			description: "Search files".repeat(20),
			input_schema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
		},
	];
	if (shuffled) tools.reverse();
	tools[tools.length - 1].cache_control = { type: "ephemeral" };
	return tools;
}

const STATIC_PROMPT =
	"You are Claude Code, Anthropic's official CLI for Claude.\n".repeat(40) +
	"<rules>\n- Be concise\n</rules>\n\n<project_context>\n" +
	"Project architecture notes.\n".repeat(120) +
	"\n</project_context>\n\n<cwd>\n/home/user/repo\n</cwd>";

const FILE_BODY = Array.from({ length: 240 }, (_, i) => `export const line_${i} = "implementation detail ${i}";`).join("\n");
const NOISY_LOG = Array.from(
	{ length: 80 },
	(_, i) =>
		`\x1b[32mPASS\x1b[0m suite-${i}\rRunning ${i}%\r\x1b[32mPASS\x1b[0m suite-${i} (${i}ms)\n\n\n`,
).join("");
const FAKE_PNG_B64 = "A".repeat(16_000);

function simulate(usePiBlack, { noisySystemExtension }) {
	const stabilizer = new PrefixStabilizer();
	const seenReads = new Map();
	const persistedClears = new Map();
	const stockMessages = [];
	let prevPrefixHashes = new Map();
	let lastCacheExpiresAt = 0;
	let now = 1_000_000;

	let totalReadTokens = 0;
	let totalWrite5m = 0;
	let totalWrite1h = 0;
	let totalUncachedInput = 0;
	let driftMisses = 0;
	let effortSavedTurns = 0;
	let observedTokens = 0;

	for (let turn = 1; turn <= 25; turn++) {
		// 6-minute coffee break before turn 14; 45s between normal turns.
		now += turn === 14 ? 6 * 60 * 1000 : 45 * 1000;
		const utilization = turn >= 20 ? 0.86 : 0.35 + turn * 0.02;
		const reloaded = turn === 10 || turn === 18;
		const dynamicSystem = noisySystemExtension
			? `${STATIC_PROMPT}\nClock: 2026-12-03T18:${String(turn).padStart(2, "0")}:00Z`
			: STATIC_PROMPT;

		// Build turn's new tool output + user message.
		if (turn === 2 || turn === 7 || turn === 16) {
			// Identical re-read of src/app.ts
			const content =
				usePiBlack && seenReads.get("src/app.ts") === hash(FILE_BODY)
					? "[Unchanged — byte-identical to earlier read of src/app.ts (240 lines) still in context.]"
					: FILE_BODY;
			seenReads.set("src/app.ts", hash(FILE_BODY));
			stockMessages.push(
				{ role: "assistant", content: [{ type: "toolCall", id: `r${turn}`, name: "read", arguments: { path: "src/app.ts" } }] },
				{ role: "toolResult", toolCallId: `r${turn}`, toolName: "read", content: [{ type: "text", text: content }] },
			);
		} else if (turn % 3 === 0) {
			const logText = usePiBlack ? sanitizeToolResultText(NOISY_LOG) : NOISY_LOG;
			stockMessages.push(
				{ role: "assistant", content: [{ type: "toolCall", id: `b${turn}`, name: "bash", arguments: { command: "npm test" } }] },
				{ role: "toolResult", toolCallId: `b${turn}`, toolName: "bash", content: [{ type: "text", text: logText }] },
			);
		} else if (turn === 4 || turn === 8 || turn === 12) {
			stockMessages.push(
				{ role: "assistant", content: [{ type: "toolCall", id: `img${turn}`, name: "screenshot", arguments: {} }] },
				{ role: "toolResult", toolCallId: `img${turn}`, toolName: "screenshot", content: [{ type: "image", mimeType: "image/png", data: FAKE_PNG_B64 }] },
			);
		}
		stockMessages.push({
			role: "user",
			content: [{ type: "text", text: `Turn ${turn}: continue refactoring and verify tests.`, cache_control: { type: "ephemeral" } }],
		});

		// Simulate Pi's ephemeral `context` hook (operates on a clone of stockMessages).
		let turnMessages = structuredClone(stockMessages);
		const isCold = now > lastCacheExpiresAt;
		if (usePiBlack) {
			turnMessages = applyPersistedMicrocompact(turnMessages, persistedClears).messages;
			if (isCold && turn > 1) {
				const compacted = microcompactMessages(turnMessages, { evictColdImages: true });
				if (compacted) {
					turnMessages = compacted.messages;
					for (const entry of compacted.clearedEntries) {
						persistedClears.set(entry.toolCallId, {
							...(entry.tombstone ? { tombstone: entry.tombstone } : {}),
							...(entry.evictImages ? { evictImages: true } : {}),
						});
					}
					if (compacted.clearedToolCallIds.includes("r2")) seenReads.delete("src/app.ts");
				}
			}
		}

		// Convert to Anthropic-shaped payload.
		const wireMessages = turnMessages.map((m, idx) => {
			if (m.role === "toolResult") {
				return {
					role: "user",
					content: m.content.map((b) =>
						b.type === "image"
							? { type: "tool_result", tool_use_id: m.toolCallId, content: [{ type: "image", source: { type: "base64", media_type: b.mimeType, data: b.data } }] }
							: { type: "tool_result", tool_use_id: m.toolCallId, content: b.text },
					),
				};
			}
			const cloned = { ...m, content: Array.isArray(m.content) ? m.content.map((b) => ({ ...b })) : m.content };
			if (idx < turnMessages.length - 1 && Array.isArray(cloned.content)) {
				for (const b of cloned.content) delete b.cache_control;
			}
			return cloned;
		});
		wireMessages.push({ role: "system", content: [], output_config: { effort: "high" } });

		let payload = {
			model: "claude-opus-5-5",
			tools: makeBaseTools(reloaded),
			system: [
				{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.336.b06; cc_entrypoint=cli; cch=00000;" },
				{ type: "text", text: "You are a Claude agent, built on Anthropic's Claude Agent SDK." },
				{ type: "text", text: dynamicSystem, cache_control: { type: "ephemeral" } },
			],
			messages: wireMessages,
			output_config: { effort: "low" },
			betas: ["claude-code-20250219", "oauth-2025-04-20"],
		};

		let msgTtlMs = 5 * 60 * 1000;
		let isLongWrite = false;
		if (usePiBlack) {
			const stabilized = stabilizer.stabilize("bench-session", payload);
			const opt = optimizeAnthropicPayload(stabilized.payload, {
				ttlMode: "auto",
				autoTtlThresholdTokens: 12_000,
				observedCachedTokens: observedTokens,
				fiveHourUtilization: utilization,
			});
			payload = opt.payload;
			msgTtlMs = opt.effectiveMessageTtlMs;
			isLongWrite = msgTtlMs > 5 * 60 * 1000;
			if (opt.effortDowngraded) effortSavedTurns++;
		}

		// Simulate Anthropic prefix-cache evaluation across tools, system, AND every message!
		const stripCC = (v) => {
			if (Array.isArray(v)) return v.map(stripCC);
			if (v && typeof v === "object") {
				const o = {};
				for (const [k, val] of Object.entries(v)) {
					if (k !== "cache_control") o[k] = stripCC(val);
				}
				return o;
			}
			return v;
		};
		const cleanTools = payload.tools.map(stripCC);
		const cleanSystem = payload.system.slice(1).map(stripCC);
		const cleanMessages = payload.messages.map(stripCC);

		// Compute cumulative hashes for every prefix boundary in this turn.
		const currentHashes = new Map();
		const toolsKey = hash({ tools: cleanTools });
		currentHashes.set(toolsKey, tok(cleanTools));
		const sysKey = hash({ tools: cleanTools, system: cleanSystem });
		currentHashes.set(sysKey, tok(cleanTools) + tok(cleanSystem));
		let accMsgs = [];
		let accMsgToks = 0;
		for (let i = 0; i < cleanMessages.length; i++) {
			accMsgs.push(cleanMessages[i]);
			accMsgToks += tok(cleanMessages[i]);
			const mKey = hash({ tools: cleanTools, system: cleanSystem, messages: accMsgs });
			currentHashes.set(mKey, tok(cleanTools) + tok(cleanSystem) + accMsgToks);
		}

		const totalPrompt = tok(cleanTools) + tok(cleanSystem) + accMsgToks;
		let matchedTokens = 0;
		if (turn > 1 && now <= lastCacheExpiresAt) {
			for (const [k, tokens] of prevPrefixHashes.entries()) {
				if (currentHashes.has(k) && tokens > matchedTokens) {
					matchedTokens = tokens;
				}
			}
		}

		const writeTokens = Math.max(0, totalPrompt - matchedTokens);
		if (matchedTokens > 0) {
			totalReadTokens += matchedTokens;
			if (isLongWrite) totalWrite1h += writeTokens;
			else totalWrite5m += writeTokens;
			if (matchedTokens <= tok(cleanTools) + tok(cleanSystem) && turn > 2) {
				// Message prefix missed completely even though cache was warm!
				driftMisses++;
			}
		} else {
			if (turn > 1 && now <= lastCacheExpiresAt) driftMisses++;
			if (isLongWrite) totalWrite1h += totalPrompt;
			else totalWrite5m += totalPrompt;
		}

		totalUncachedInput += 50;
		observedTokens = totalPrompt;
		// Record only hashes at actual cache_control breakpoints for next turn lookup.
		prevPrefixHashes = new Map();
		if (payload.tools.some((t) => t.cache_control)) prevPrefixHashes.set(toolsKey, tok(cleanTools));
		if (payload.system.some((s) => s.cache_control)) prevPrefixHashes.set(sysKey, tok(cleanTools) + tok(cleanSystem));
		accMsgs = [];
		accMsgToks = 0;
		for (let i = 0; i < payload.messages.length; i++) {
			accMsgs.push(cleanMessages[i]);
			accMsgToks += tok(cleanMessages[i]);
			const hasCC = Array.isArray(payload.messages[i].content) && payload.messages[i].content.some((b) => b.cache_control);
			if (hasCC) {
				const mKey = hash({ tools: cleanTools, system: cleanSystem, messages: accMsgs });
				prevPrefixHashes.set(mKey, tok(cleanTools) + tok(cleanSystem) + accMsgToks);
			}
		}
		lastCacheExpiresAt = now + msgTtlMs;
	}

	const rawPrompt = totalReadTokens + totalWrite5m + totalWrite1h + totalUncachedInput;
	const effectiveUnits =
		totalUncachedInput * 1.0 +
		totalReadTokens * 0.1 +
		totalWrite5m * 1.25 +
		totalWrite1h * 2.0;
	return {
		rawPrompt,
		effectiveUnits: Math.round(effectiveUnits),
		cacheHitPct: ((totalReadTokens / rawPrompt) * 100).toFixed(1),
		mileage: (rawPrompt / effectiveUnits).toFixed(2),
		driftMisses,
		effortSavedTurns,
	};
}

function report(label, noisySystemExtension) {
	const stock = simulate(false, { noisySystemExtension });
	const black = simulate(true, { noisySystemExtension });
	const reductionPct = (((stock.effectiveUnits - black.effectiveUnits) / stock.effectiveUnits) * 100).toFixed(1);
	const ratio = (stock.effectiveUnits / black.effectiveUnits).toFixed(2);
	console.log(`\n=== ${label} ===`);
	console.log(
		`Stock Pi  : effective=${stock.effectiveUnits.toLocaleString()} quota-tok | cache_hit=${stock.cacheHitPct}% | drift_misses=${stock.driftMisses} | mileage=${stock.mileage}x`,
	);
	console.log(
		`Pi Black  : effective=${black.effectiveUnits.toLocaleString()} quota-tok | cache_hit=${black.cacheHitPct}% | drift_misses=${black.driftMisses} | mileage=${black.mileage}x | effort_governed=${black.effortSavedTurns} turns`,
	);
	console.log(
		`Net gain  : -${reductionPct}% effective input quota (${ratio}x longer subscription mileage vs Stock Pi)`,
	);
	if (black.effectiveUnits >= stock.effectiveUnits || black.driftMisses > stock.driftMisses) {
		console.error(`Benchmark regression in "${label}": Pi Black did not outperform Stock Pi!`);
		process.exit(1);
	}
}

report("Scenario 1: Clean system prompt (6m break, /reload, dup reads, ANSI logs, screenshots)", false);
report("Scenario 2: With dynamic-timestamp extension in systemPrompt", true);
