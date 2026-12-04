#!/usr/bin/env node
/**
 * Runs real Pi 1.8 AgentSession instances against a loopback-only Anthropic mock.
 * No provider credentials or network access are used. Request bodies stay in memory.
 *
 * Default: OAuth/API-key smoke checks. --audit: also assert known audit regressions.
 */
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { patchClaudeCodeCch } from "../src/cch.ts";
import { resetSavedSettings, formatSettingsSummary } from "../src/settings.ts";
import piBlack from "../extensions/pi-black.ts";

const audit = process.argv.includes("--audit");
const MODEL_ID = "claude-opus-5-5";
const FAKE_OAUTH = "sk-ant-oat01-local-probe-only";
const FAKE_API_KEY = "sk-ant-api03-local-probe-only";
const captured = [];
let failures = 0;

function check(label, ok, detail = "") {
	console.log(`[${ok ? "PASS" : "FAIL"}] ${label}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failures++;
}

function event(type, data) {
	return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

function textResponse(text) {
	return [
		event("message_start", {
			message: {
				id: `msg_${captured.length}`,
				type: "message",
				role: "assistant",
				content: [],
				model: MODEL_ID,
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 12, output_tokens: 1 },
			},
		}),
		event("content_block_start", {
			index: 0,
			content_block: { type: "text", text: "" },
		}),
		event("content_block_delta", {
			index: 0,
			delta: { type: "text_delta", text },
		}),
		event("content_block_stop", { index: 0 }),
		event("message_delta", {
			delta: { stop_reason: "end_turn", stop_sequence: null },
			usage: { output_tokens: 1 },
		}),
		event("message_stop", {}),
	].join("");
}

function toolResponse(calls) {
	const events = [
		event("message_start", {
			message: {
				id: `msg_${captured.length}`,
				type: "message",
				role: "assistant",
				content: [],
				model: MODEL_ID,
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 12, output_tokens: 1 },
			},
		}),
	];
	for (const [index, call] of calls.entries()) {
		events.push(
			event("content_block_start", {
				index,
				content_block: { type: "tool_use", id: call.id, name: "screenshot", input: {} },
			}),
			event("content_block_delta", {
				index,
				delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) },
			}),
			event("content_block_stop", { index }),
		);
	}
	events.push(
		event("message_delta", {
			delta: { stop_reason: "tool_use", stop_sequence: null },
			usage: { output_tokens: 1 },
		}),
		event("message_stop", {}),
	);
	return events.join("");
}

const server = createServer((req, res) => {
	const chunks = [];
	req.on("data", (chunk) => chunks.push(chunk));
	req.on("end", () => {
		if (!req.url.includes("/v1/messages")) {
			res.writeHead(404).end();
			return;
		}
		const rawBody = Buffer.concat(chunks).toString("utf8");
		const json = JSON.parse(rawBody);
		const safeHeaders = Object.fromEntries(
			Object.entries(req.headers).filter(([key]) =>
				["user-agent", "x-app", "x-claude-code-session-id", "anthropic-beta"].includes(key),
			),
		);
		captured.push({ json, rawBody, headers: safeHeaders });
		const n = captured.length;
		// Three scripted requests per session: one screenshot, three more, then text.
		const response = n % 3 === 1
			? toolResponse([{ id: `shot_${n}`, input: { image: "A" } }])
			: n % 3 === 0
				? textResponse("PROBE_OK")
				: toolResponse(["A", "B", "C"].map((image, i) => ({
						id: `shot_${n}_${i}`,
						input: { image },
					})));
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(response);
	});
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const agentDir = mkdtempSync(join(tmpdir(), "pi-black-live-"));
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_BLACK_FILES_API_IMAGES = "0";
process.env.PI_BLACK_PERSIST_STATS = "0";
process.env.PI_OFFLINE = "1";

const modelsPath = join(agentDir, "models.json");
writeFileSync(modelsPath, JSON.stringify({ providers: { anthropic: { baseUrl } } }));

const screenshotTool = {
	name: "screenshot",
	label: "Screenshot",
	description: "Return a synthetic image for the local probe.",
	parameters: {
		type: "object",
		properties: { image: { type: "string", enum: ["A", "B", "C"] } },
		required: ["image"],
		additionalProperties: false,
	},
	execute: async (_id, params) => ({
		content: [{
			type: "image",
			mimeType: "image/png",
			data: Buffer.from(`synthetic-${params.image}`).toString("base64"),
		}],
		details: {},
	}),
};

async function runSession(apiKey) {
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath,
		allowModelNetwork: false,
	});
	await modelRuntime.setRuntimeApiKey("anthropic", apiKey);
	const model = {
		id: MODEL_ID,
		name: MODEL_ID,
		provider: "anthropic",
		api: "anthropic-messages",
		baseUrl,
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 4_096,
		compat: {},
	};
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: false },
		retry: { enabled: false },
		cacheWarming: "off",
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd: agentDir,
		agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPrompt: "Local Pi Black validation instance.",
		extensionFactories: [piBlack],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: agentDir,
		agentDir,
		model,
		modelRuntime,
		resourceLoader,
		sessionManager: SessionManager.inMemory(agentDir),
		settingsManager,
		tools: ["screenshot"],
		customTools: [screenshotTool],
	});
	try {
		await session.prompt("Take three screenshots, then reply PROBE_OK.");
		if (session.getLastAssistantText() !== "PROBE_OK") {
			throw new Error("Pi session did not complete the scripted turn");
		}
	} finally {
		session.dispose();
		await modelRuntime.settleCredentialWrites();
	}
}

try {
	await runSession(FAKE_OAUTH);
	await runSession(FAKE_API_KEY);
	const oauth = captured.slice(0, 3);
	const apiKey = captured.slice(3);
	check("real Pi OAuth session completed three requests", oauth.length === 3);
	const billing = oauth[0].json.system?.[0]?.text ?? "";
	check("OAuth billing block present", billing.startsWith("x-anthropic-billing-header: "));
	check("OAuth cch populated", /cch=[0-9a-f]{5};/.test(billing));
	check("OAuth session identity attached", Boolean(oauth[0].json.metadata?.user_id));
	check("OAuth thread field absent", oauth.every((request) => request.json.thread === undefined));
	check("OAuth Claude Code headers present",
		oauth.every((request) => request.headers["user-agent"]?.startsWith("claude-cli/2.1.336") && request.headers["x-app"] === "cli"));
	const resetBody = oauth[0].rawBody.replace(/cch=[0-9a-f]{5}/, "cch=00000");
	const recomputed = /cch=([0-9a-f]{5})/.exec(patchClaudeCodeCch(resetBody))?.[1];
	const actual = /cch=([0-9a-f]{5})/.exec(billing)?.[1];
	check("captured OAuth cch recomputes", recomputed === actual, `${actual} vs ${recomputed}`);
	check("OAuth billing carries native cli attribution fields",
		/cc_prompt_id=[0-9a-f-]{36}; cc_turn_origin=human; cc_prompt_index=\d+; cc_turn_index=\d+;$/.test(billing));
	check("API-key request skips billing transform", apiKey.every((request) =>
		!request.json.system?.some((block) => block.text?.startsWith("x-anthropic-billing-header: ")),
	));
	const toolResults = apiKey[2].json.messages.flatMap((message) =>
		Array.isArray(message.content)
			? message.content.filter((block) => block.type === "tool_result")
			: [],
	);
	check("API-key image dedup is gated off (hooks are OAuth-only)", !toolResults.some((block) =>
		JSON.stringify(block.content).includes("Identical image to earlier"),
	));
	if (audit) {
		const promptFields = ["cc_prompt_id", "cc_turn_origin", "cc_prompt_index", "cc_turn_index"];
		check("FIX: OAuth billing emits native prompt/turn fields", promptFields.every((key) => billing.includes(`${key}=`)));
		const nativeBilling = "x-anthropic-billing-header: cc_version=2.1.336.abc; cc_entrypoint=cli; cch=2c2e7; cc_prompt_id=06e741b1-9902-4a89-8712-e63ad12fa463; cc_turn_origin=human; cc_prompt_index=1; cc_turn_index=1;";
		const nativeBody = JSON.stringify({ system: [{ type: "text", text: nativeBilling }], messages: [{ role: "user", content: "x" }] });
		let idempotent = false;
		try { idempotent = patchClaudeCodeCch(nativeBody) === nativeBody; } catch { idempotent = false; }
		check("FIX: native-shaped trailing fields are cch-idempotent", idempotent);
		const config = join(agentDir, "settings.json");
		writeFileSync(config, JSON.stringify({ settings: { cacheTtl: "1h" }, prefixCacheCompaction: { enabled: false } }));
		resetSavedSettings(undefined, config, {});
		check("FIX: reset-all clears active legacy prefix setting",
			!formatSettingsSummary(config, {}).includes("prefixCacheCompaction: off [saved]"));
	}
} finally {
	server.close();
	if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
}

console.log(`\n${audit ? "Audit" : "Smoke"} validation: ${failures === 0 ? "PASS" : "FAIL"} (${failures} failing checks).`);
process.exitCode = failures === 0 ? 0 : 1;
