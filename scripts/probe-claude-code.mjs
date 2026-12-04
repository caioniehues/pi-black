#!/usr/bin/env node
/**
 * Local-only wire-parity drift detector: compares the locally installed `claude`
 * CLI against `pi-black` using an ephemeral 127.0.0.1 mock SSE server and a
 * temporary isolated CLAUDE_CONFIG_DIR with synthetic credentials.
 *
 * Never reads ~/.claude.json, never contacts api.anthropic.com, and never
 * prints authorization headers or tokens.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeContext } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { wrapAnthropicProvider } from "../src/anthropic-provider.ts";
import { resolveCacheTtlMode } from "../src/cache-optimizer.ts";
import {
	CLAUDE_CODE_VERSION,
	claudeCodeVersionFingerprint,
	resolveThinkingDisplayMode,
} from "../src/claude-code-protocol.ts";

const PROBE_PROMPT = "Reply with exactly: PROBE_OK";
const FAKE_DEVICE_ID = "f".repeat(64);
const FAKE_ACCOUNT_UUID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const FAKE_SESSION_ID = "11111111-2222-4333-8444-555555555555";
const FAKE_OAUTH_TOKEN = "sk-ant-oat01-local-probe-only";

const SSE_OK = [
	'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_probe","type":"message","role":"assistant","content":[],"model":"claude-opus-5-5","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":1}}}',
	'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
	'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"PROBE_OK"}}',
	'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
	'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}',
	'event: message_stop\ndata: {"type":"message_stop"}',
].join("\n\n") + "\n\n";

function startMockServer() {
	const captured = [];
	const server = createServer((req, res) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			if ((req.url ?? "").includes("/v1/messages")) {
				const rawBody = Buffer.concat(chunks).toString("utf8");
				const safeHeaders = {};
				for (const [k, v] of Object.entries(req.headers)) {
					const lower = k.toLowerCase();
					if (lower === "authorization" || lower === "x-api-key" || lower === "cookie") continue;
					safeHeaders[lower] = v;
				}
				captured.push({
					url: req.url,
					headers: safeHeaders,
					json: JSON.parse(rawBody),
				});
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.end(SSE_OK);
			} else {
				res.writeHead(200, { "content-type": "application/json" });
				res.end("{}");
			}
		});
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			resolve({
				baseUrl: `http://127.0.0.1:${port}`,
				captured,
				close: () => new Promise((r) => server.close(() => r())),
			});
		});
	});
}

async function probeClaudeCli(baseUrl) {
	const tmpDir = mkdtempSync(join(tmpdir(), "pi-black-cc-probe-"));
	writeFileSync(
		join(tmpDir, ".claude.json"),
		JSON.stringify({
			userID: FAKE_DEVICE_ID,
			oauthAccount: { accountUuid: FAKE_ACCOUNT_UUID },
			hasCompletedOnboarding: true,
		}),
	);
	try {
		await new Promise((resolve, reject) => {
			const child = spawn(
				"claude",
				["-p", PROBE_PROMPT, "--no-session-persistence"],
				{
					env: {
						PATH: process.env.PATH,
						HOME: tmpDir,
						CLAUDE_CONFIG_DIR: tmpDir,
						ANTHROPIC_BASE_URL: baseUrl,
						ANTHROPIC_AUTH_TOKEN: FAKE_OAUTH_TOKEN,
						DISABLE_TELEMETRY: "1",
						DISABLE_AUTOUPDATER: "1",
					},
					stdio: ["ignore", "pipe", "pipe"],
				},
			);
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				reject(new Error("claude probe timed out after 10s"));
			}, 10_000);
			child.on("error", (err) => {
				clearTimeout(timer);
				reject(err);
			});
			child.on("close", () => {
				clearTimeout(timer);
				resolve();
			});
		});
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
}

async function probePiBlack(baseUrl) {
	const anthropic = builtinProviders().find((p) => p.id === "anthropic");
	if (!anthropic) throw new Error("Missing built-in anthropic provider");
	const wrapped = wrapAnthropicProvider(anthropic, {
		deviceId: FAKE_DEVICE_ID,
		accountUuid: FAKE_ACCOUNT_UUID,
	});
	const model = {
		id: "claude-opus-5-5",
		name: "Claude Opus 5.5",
		provider: "anthropic",
		api: "anthropic-messages",
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 16_384,
		compat: {
			forceAdaptiveThinking: true,
		},
	};
	await wrapped
		.streamSimple(
			model,
			normalizeContext({
				systemPrompt: "Pi probe system",
				messages: [{ role: "user", content: PROBE_PROMPT, timestamp: 1 }],
			}),
			{
				apiKey: FAKE_OAUTH_TOKEN,
				sessionId: FAKE_SESSION_ID,
				reasoning: "medium",
			},
		)
		.result();
}

const server = await startMockServer();
let failures = 0;

function check(label, ok, detail) {
	const mark = ok ? "PASS" : "FAIL";
	console.log(`[${mark}] ${label}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failures++;
}

try {
	await probeClaudeCli(server.baseUrl);
	const ccReq = server.captured[0];
	if (!ccReq) {
		console.error("Failed to capture a /v1/messages request from local claude CLI.");
		process.exit(2);
	}

	await probePiBlack(server.baseUrl);
	const pbReq = server.captured[1];
	if (!pbReq) {
		console.error("Failed to capture a /v1/messages request from pi-black.");
		process.exit(2);
	}

	const ccBilling = ccReq.json.system?.[0]?.text ?? "";
	const pbBilling = pbReq.json.system?.[0]?.text ?? "";
	const ccMatch = /cc_version=([0-9.]+)\.([0-9a-f]{3});/u.exec(ccBilling);
	const ccVersion = ccMatch?.[1] ?? "unknown";
	const ccFp = ccMatch?.[2] ?? "unknown";
	const computedFp = await claudeCodeVersionFingerprint(
		[{ role: "user", content: PROBE_PROMPT, timestamp: 1 }],
		ccVersion,
	);

	check(
		"cc_version fingerprint algorithm matches local claude",
		ccFp === computedFp,
		`claude=${ccVersion}.${ccFp}, pi-black-formula=${ccVersion}.${computedFp}`,
	);
	check(
		"CLAUDE_CODE_VERSION matches local claude",
		CLAUDE_CODE_VERSION === ccVersion,
		`pi-black=${CLAUDE_CODE_VERSION}, local claude=${ccVersion}`,
	);
	check(
		"system[1] Agent SDK prompt matches verbatim",
		ccReq.json.system?.[1]?.text === pbReq.json.system?.[1]?.text,
		pbReq.json.system?.[1]?.text,
	);
	check(
		"x-app header matches",
		ccReq.headers["x-app"] === pbReq.headers["x-app"],
		`claude=${ccReq.headers["x-app"]}, pi-black=${pbReq.headers["x-app"]}`,
	);
	check(
		"x-claude-code-session-id present on both",
		Boolean(ccReq.headers["x-claude-code-session-id"]) &&
			Boolean(pbReq.headers["x-claude-code-session-id"]),
	);
	check(
		"pi-black sends x-client-request-id and patched cch",
		/^[0-9a-f-]{36}$/u.test(String(pbReq.headers["x-client-request-id"] ?? "")) &&
			/(?:^|;\s*)cch=[0-9a-f]{5}(?:;|$)/u.test(pbBilling) &&
			!pbBilling.includes("cch=00000"),
	);

	const ccMetaKeys = Object.keys(JSON.parse(ccReq.json.metadata?.user_id ?? "{}")).sort();
	const pbMetaKeys = Object.keys(JSON.parse(pbReq.json.metadata?.user_id ?? "{}")).sort();
	check(
		"metadata.user_id JSON schema matches",
		JSON.stringify(ccMetaKeys) === JSON.stringify(pbMetaKeys),
		ccMetaKeys.join(", "),
	);
	check(
		"system[1] cache_control present on both (ephemeral)",
		ccReq.json.system?.[1]?.cache_control?.type === "ephemeral" &&
			pbReq.json.system?.[1]?.cache_control?.type === "ephemeral",
		`claude=${JSON.stringify(ccReq.json.system?.[1]?.cache_control)}, pi-black=${JSON.stringify(pbReq.json.system?.[1]?.cache_control)}`,
	);
	const expectedThinkingDisplay = resolveThinkingDisplayMode();
	check(
		"thinking.display matches configured mode (claude defaults to omitted; pi-black defaults to summarized)",
		(ccReq.json.thinking?.display === "omitted" ||
			ccReq.json.thinking?.display === "summarized") &&
			(expectedThinkingDisplay === "preserve" ||
				pbReq.json.thinking?.display === expectedThinkingDisplay),
		`claude=${ccReq.json.thinking?.display}, pi-black=${pbReq.json.thinking?.display}`,
	);
	check(
		"context_management edits parity matches local claude",
		JSON.stringify(ccReq.json.context_management) ===
			JSON.stringify(pbReq.json.context_management),
		JSON.stringify(pbReq.json.context_management),
	);
	const pbBetas = String(pbReq.headers["anthropic-beta"] ?? "");
	const expectExtendedTtlBeta = resolveCacheTtlMode() !== "5m";
	check(
		`pi-black sends context-management, thinking-token-count, and effort betas${expectExtendedTtlBeta ? " (+ extended-cache-ttl)" : ""}`,
		(!expectExtendedTtlBeta ||
			pbBetas.includes("extended-cache-ttl-2025-04-11")) &&
			pbBetas.includes("context-management-2025-06-27") &&
			pbBetas.includes("thinking-token-count-2026-05-13") &&
			pbBetas.includes("effort-2025-11-24"),
		pbBetas,
	);

	console.log(
		`[INFO] URL: claude=${ccReq.url} | pi-black=${pbReq.url}`,
	);
	console.log(
		`[INFO] user-agent: claude="${ccReq.headers["user-agent"]}" | pi-black="${pbReq.headers["user-agent"]}"`,
	);
	console.log(
		`[INFO] top-level keys only in claude: ${Object.keys(ccReq.json).filter((k) => !(k in pbReq.json)).join(", ") || "(none)"}`,
	);
} finally {
	await server.close();
}

process.exit(failures > 0 ? 1 : 0);
