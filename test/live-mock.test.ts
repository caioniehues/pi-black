import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
	type Api,
	type Model,
	normalizeContext,
} from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { afterEach, describe, expect, it } from "vitest";
import { wrapAnthropicProvider } from "../src/anthropic-provider.ts";
import {
	CLAUDE_CODE_VERSION,
	patchClaudeCodeCch,
} from "../src/claude-code-protocol.ts";
import {
	buildSummaryPayload,
	buildWarmupPayload,
} from "../src/prefix-cache.ts";

interface CapturedRequest {
	method: string;
	url: string;
	headers: Record<string, string | string[] | undefined>;
	rawBody: string;
	json: Record<string, unknown>;
}

const activeServers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
	await Promise.all(
		activeServers.splice(0).map(
			(server) =>
				new Promise<void>((resolve) => {
					server.close(() => resolve());
				}),
		),
	);
});

function sseTextResponse(
	text: string,
	options?: {
		id?: string;
		model?: string;
		stopReason?: string;
		cacheRead?: number;
		toolCall?: { id: string; name: string; input: Record<string, unknown> };
	},
): string {
	const id = options?.id ?? "msg_mock_01";
	const model = options?.model ?? "claude-opus-5-5";
	const stopReason =
		options?.stopReason ?? (options?.toolCall ? "tool_use" : "end_turn");
	const usage = {
		input_tokens: 12,
		output_tokens: 8,
		cache_read_input_tokens: options?.cacheRead ?? 0,
		cache_creation_input_tokens: 0,
	};
	const events: string[] = [
		`event: message_start\ndata: ${JSON.stringify({
			type: "message_start",
			message: {
				id,
				type: "message",
				role: "assistant",
				content: [],
				model,
				stop_reason: null,
				stop_sequence: null,
				usage,
			},
		})}`,
	];
	let blockIndex = 0;
	if (text) {
		events.push(
			`event: content_block_start\ndata: ${JSON.stringify({
				type: "content_block_start",
				index: blockIndex,
				content_block: { type: "text", text: "" },
			})}`,
			`event: content_block_delta\ndata: ${JSON.stringify({
				type: "content_block_delta",
				index: blockIndex,
				delta: { type: "text_delta", text },
			})}`,
			`event: content_block_stop\ndata: ${JSON.stringify({
				type: "content_block_stop",
				index: blockIndex,
			})}`,
		);
		blockIndex++;
	}
	if (options?.toolCall) {
		events.push(
			`event: content_block_start\ndata: ${JSON.stringify({
				type: "content_block_start",
				index: blockIndex,
				content_block: {
					type: "tool_use",
					id: options.toolCall.id,
					name: options.toolCall.name,
					input: {},
				},
			})}`,
			`event: content_block_delta\ndata: ${JSON.stringify({
				type: "content_block_delta",
				index: blockIndex,
				delta: {
					type: "input_json_delta",
					partial_json: JSON.stringify(options.toolCall.input),
				},
			})}`,
			`event: content_block_stop\ndata: ${JSON.stringify({
				type: "content_block_stop",
				index: blockIndex,
			})}`,
		);
	}
	events.push(
		`event: message_delta\ndata: ${JSON.stringify({
			type: "message_delta",
			delta: { stop_reason: stopReason, stop_sequence: null },
			usage: { output_tokens: 8 },
		})}`,
		`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
	);
	return `${events.join("\n\n")}\n\n`;
}

async function startMockAnthropicServer(
	responder: (
		captured: CapturedRequest,
		index: number,
		res: ServerResponse,
	) => void,
): Promise<{ baseUrl: string; requests: CapturedRequest[] }> {
	const requests: CapturedRequest[] = [];
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const rawBody = Buffer.concat(chunks).toString("utf8");
			const captured: CapturedRequest = {
				method: req.method ?? "POST",
				url: req.url ?? "",
				headers: req.headers,
				rawBody,
				json: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {},
			};
			const index = requests.length;
			requests.push(captured);
			responder(captured, index, res);
		});
	});
	activeServers.push(server);
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const { port } = server.address() as AddressInfo;
	return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

function builtinAnthropicProvider() {
	const anthropic = builtinProviders().find((p) => p.id === "anthropic");
	if (!anthropic) throw new Error("Missing built-in anthropic provider");
	return anthropic;
}

function makeModel(baseUrl: string): Model<Api> {
	return {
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
			supportsMessageThreads: true,
		},
	} as Model<Api>;
}

const TEST_IDENTITY = {
	deviceId: "f".repeat(64),
	accountUuid: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
};
const TEST_SESSION_ID = "11111111-2222-4333-8444-555555555555";
const FAKE_OAUTH_TOKEN = "sk-ant-oat-mock-test-token";

function expectedCchForWireBody(rawBody: string): string {
	const withPlaceholder = rawBody.replace(
		/cch=[0-9a-f]{5};/u,
		"cch=00000;",
	);
	const repatched = patchClaudeCodeCch(withPlaceholder);
	const match = /cch=([0-9a-f]{5});/u.exec(repatched);
	if (!match) throw new Error("Failed to recompute expected cch");
	return match[1];
}

describe("Live-mock end-to-end Anthropic OAuth wire compatibility", () => {
	it("streams a full OAuth request matching Claude Code 2.1.336 headers, system blocks, metadata, and cch", async () => {
		const { baseUrl, requests } = await startMockAnthropicServer((_req, _i, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(sseTextResponse("PROBE_OK"));
		});

		const anthropic = builtinAnthropicProvider();
		const wrapped = wrapAnthropicProvider(anthropic, TEST_IDENTITY);
		const model = makeModel(baseUrl);
		const context = normalizeContext({
			systemPrompt: "Pi custom system prompt",
			messages: [
				{ role: "user", content: "Reply with exactly: PROBE_OK", timestamp: 1 },
			],
		});

		const result = await wrapped
			.streamSimple(model, context, {
				apiKey: FAKE_OAUTH_TOKEN,
				sessionId: TEST_SESSION_ID,
			})
			.result();

		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "text", text: "PROBE_OK" }]);
		expect(requests).toHaveLength(1);

		const req = requests[0];
		expect(req.url).toBe("/v1/messages?beta=true");
		expect(req.headers.authorization).toBe(`Bearer ${FAKE_OAUTH_TOKEN}`);
		expect(req.headers["user-agent"]).toBe(
			`claude-cli/${CLAUDE_CODE_VERSION} (external, cli)`,
		);
		expect(req.headers["x-app"]).toBe("cli");
		expect(req.headers["x-claude-code-session-id"]).toBe(TEST_SESSION_ID);
		expect(req.headers["x-client-request-id"]).toMatch(/^[0-9a-f-]{36}$/u);
		expect(String(req.headers["anthropic-beta"])).toContain("claude-code-20250219");
		expect(String(req.headers["anthropic-beta"])).toContain("oauth-2025-04-20");
		expect(String(req.headers["anthropic-beta"])).not.toContain("message-threads");
		expect(req.json).not.toHaveProperty("thread");

		const system = req.json.system as Array<{
			type: string;
			text: string;
			cache_control?: unknown;
		}>;
		expect(system).toHaveLength(3);
		const expectedCch = expectedCchForWireBody(req.rawBody);
		expect(system[0].type).toBe("text");
		expect(system[0].cache_control).toBeUndefined();
		expect(system[0].text).toMatch(
			/ cc_prompt_id=[0-9a-f-]{36}; cc_turn_origin=human; cc_prompt_index=\d+; cc_turn_index=\d+;$/,
		);
		expect(
			system[0].text.startsWith(
				`x-anthropic-billing-header: cc_version=${CLAUDE_CODE_VERSION}.b06; cc_entrypoint=cli; cch=${expectedCch};`,
			),
		).toBe(true);
		expect(system[1]).toEqual({
			type: "text",
			text: "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
			cache_control: { type: "ephemeral" },
		});
		expect(system[2]).toMatchObject({
			type: "text",
			text: "Pi custom system prompt",
			cache_control: { type: "ephemeral" },
		});
		expect(String(req.headers["anthropic-beta"])).not.toContain(
			"extended-cache-ttl-2025-04-11",
		);
		expect(req.json.metadata).toEqual({
			user_id: JSON.stringify({
				device_id: TEST_IDENTITY.deviceId,
				account_uuid: TEST_IDENTITY.accountUuid,
				session_id: TEST_SESSION_ID,
			}),
		});
	});

	it("retries cleanly on 429 with a fresh x-client-request-id and valid cch on both attempts", async () => {
		const { baseUrl, requests } = await startMockAnthropicServer((_req, index, res) => {
			if (index === 0) {
				res.writeHead(429, {
					"content-type": "application/json",
					"retry-after": "0",
				});
				res.end(
					JSON.stringify({
						type: "error",
						error: { type: "rate_limit_error", message: "try again" },
					}),
				);
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(sseTextResponse("RECOVERED"));
		});

		const anthropic = builtinAnthropicProvider();
		const wrapped = wrapAnthropicProvider(anthropic, TEST_IDENTITY);
		const result = await wrapped
			.streamSimple(
				makeModel(baseUrl),
				normalizeContext({
					systemPrompt: "Pi system",
					messages: [{ role: "user", content: "Reply with exactly: PROBE_OK", timestamp: 1 }],
				}),
				{
					apiKey: FAKE_OAUTH_TOKEN,
					sessionId: TEST_SESSION_ID,
					maxRetries: 2,
				},
			)
			.result();

		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "text", text: "RECOVERED" }]);
		expect(requests).toHaveLength(2);
		expect(requests[0].headers["x-client-request-id"]).not.toBe(
			requests[1].headers["x-client-request-id"],
		);
		for (const req of requests) {
			const system = req.json.system as Array<{ text: string }>;
			expect(system[0].text).toContain(
				`cch=${expectedCchForWireBody(req.rawBody)};`,
			);
		}
	});

	it("remaps Claude Code tool names and keeps multi-turn OAuth requests thread-less", async () => {
		const { baseUrl, requests } = await startMockAnthropicServer((_req, index, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			if (index === 0) {
				res.end(
					sseTextResponse("", {
						id: "msg_turn_1",
						toolCall: {
							id: "toolu_01",
							name: "Read",
							input: { path: "README.md" },
						},
					}),
				);
				return;
			}
			res.end(sseTextResponse("Read complete", { id: "msg_turn_2" }));
		});

		const anthropic = builtinAnthropicProvider();
		const wrapped = wrapAnthropicProvider(anthropic, TEST_IDENTITY);
		const model = makeModel(baseUrl);
		const tools = [
			{
				name: "read",
				description: "Read a file",
				parameters: {
					type: "object",
					properties: { path: { type: "string" } },
					required: ["path"],
				} as never,
			},
		];

		const turn1 = await wrapped
			.streamSimple(
				model,
				normalizeContext({
					systemPrompt: "Pi system",
					tools,
					messages: [{ role: "user", content: "Read README.md", timestamp: 1 }],
				}),
				{ apiKey: FAKE_OAUTH_TOKEN, sessionId: TEST_SESSION_ID },
			)
			.result();

		expect(turn1.stopReason).toBe("toolUse");
		expect(turn1.content[0]).toMatchObject({
			type: "toolCall",
			name: "read",
			arguments: { path: "README.md" },
		});

		const turn2 = await wrapped
			.streamSimple(
				model,
				normalizeContext({
					systemPrompt: "Pi system",
					tools,
					messages: [
						{ role: "user", content: "Read README.md", timestamp: 1 },
						turn1,
						{
							role: "toolResult",
							toolCallId: "toolu_01",
							toolName: "read",
							content: [{ type: "text", text: "# Pi Black" }],
							isError: false,
							timestamp: 2,
						},
					],
				}),
				{ apiKey: FAKE_OAUTH_TOKEN, sessionId: TEST_SESSION_ID },
			)
			.result();

		expect(turn2.stopReason).toBe("stop");
		expect(requests).toHaveLength(2);
		expect((requests[0].json.tools as Array<{ name: string }>)[0].name).toBe("Read");
		expect(requests[1].json).not.toHaveProperty("thread");
		expect(requests[1].json.system).toBeDefined();
		expect(requests[1].json.tools).toBeDefined();
	});

	it("leaves API-key requests completely untouched", async () => {
		const { baseUrl, requests } = await startMockAnthropicServer((_req, _i, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(sseTextResponse("API_OK"));
		});

		const anthropic = builtinAnthropicProvider();
		const wrapped = wrapAnthropicProvider(anthropic, TEST_IDENTITY);
		const result = await wrapped
			.streamSimple(
				makeModel(baseUrl),
				normalizeContext({
					systemPrompt: "Plain API system",
					messages: [{ role: "user", content: "hi", timestamp: 1 }],
				}),
				{ apiKey: "sk-ant-api03-test-key" },
			)
			.result();

		expect(result.stopReason).toBe("stop");
		expect(requests).toHaveLength(1);
		expect(requests[0].headers["x-api-key"]).toBe("sk-ant-api03-test-key");
		expect(String(requests[0].headers["user-agent"])).not.toContain("claude-cli/");
		const system = requests[0].json.system as Array<{ text: string }>;
		expect(system).toHaveLength(1);
		expect(system[0].text).toBe("Plain API system");
	});

	it("replays prefix-cache summary and warm-up requests through OAuth with valid cch and session headers", async () => {
		const { baseUrl, requests } = await startMockAnthropicServer((_req, index, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			if (index === 0) {
				res.end(sseTextResponse("Initial answer"));
			} else if (index === 1) {
				res.end(
					sseTextResponse("## Goal\nCompacted summary", { cacheRead: 12_345 }),
				);
			} else {
				res.end(sseTextResponse("W", { stopReason: "max_tokens" }));
			}
		});

		const anthropic = builtinAnthropicProvider();
		const wrapped = wrapAnthropicProvider(anthropic, TEST_IDENTITY);
		const model = makeModel(baseUrl);
		const originalContext = normalizeContext({
			systemPrompt: "Pi prefix-cached system",
			messages: [
				{ role: "user", content: "Reply with exactly: PROBE_OK", timestamp: 1 },
			],
		});

		// Turn 1: real request captured before fetch.
		let capturedBeforeFetch: Record<string, unknown> | undefined;
		await wrapped
			.streamSimple(model, originalContext, {
				apiKey: FAKE_OAUTH_TOKEN,
				sessionId: TEST_SESSION_ID,
				onPayload: (payload) => {
					capturedBeforeFetch = structuredClone(
						payload as Record<string, unknown>,
					);
					return payload;
				},
			})
			.result();

		if (!capturedBeforeFetch) {
			throw new Error("Expected turn 1 payload to be captured");
		}
		const capturedTurn1 = capturedBeforeFetch;

		// Turn 2: prefix-cache compaction summary replay.
		const summaryPayload = buildSummaryPayload(capturedTurn1, 8000);
		const summaryResult = await wrapped
			.streamSimple(
				model,
				normalizeContext({
					systemPrompt: "",
					messages: [{ role: "user", content: "ignored-context-prompt", timestamp: 2 }],
				}),
				{
					apiKey: FAKE_OAUTH_TOKEN,
					sessionId: TEST_SESSION_ID,
					onPayload: () => summaryPayload,
				},
			)
			.result();

		expect(summaryResult.usage.cacheRead).toBe(12_345);

		// Turn 3: post-compaction 1-token warm-up using x-session-id header fallback (no options.sessionId).
		await wrapped
			.streamSimple(
				model,
				normalizeContext({
					systemPrompt: "",
					messages: [{ role: "user", content: "## Goal\nCompacted summary", timestamp: 3 }],
				}),
				{
					apiKey: FAKE_OAUTH_TOKEN,
					maxTokens: 1,
					headers: { "x-session-id": TEST_SESSION_ID },
					onPayload: (built) =>
						buildWarmupPayload(
							capturedTurn1,
							built as Record<string, unknown>,
						),
				},
			)
			.result();

		expect(requests).toHaveLength(3);

		// Verify turn 2 (summary replay) preserved prefix, cc_version from payload.messages, and recomputed cch.
		const req1 = requests[0];
		const req2 = requests[1];
		const req3 = requests[2];

		const req2Billing = (req2.json.system as Array<{ text: string }>)[0].text;
		expect(req2Billing).toMatch(
			/ cc_prompt_id=[0-9a-f-]{36}; cc_turn_origin=human; cc_prompt_index=\d+; cc_turn_index=\d+;$/,
		);
		expect(
			req2Billing.startsWith(
				`x-anthropic-billing-header: cc_version=${CLAUDE_CODE_VERSION}.b06; cc_entrypoint=cli; cch=${expectedCchForWireBody(req2.rawBody)};`,
			),
		).toBe(true);
		expect((req2.json.system as Array<unknown>).slice(1)).toEqual(
			(req1.json.system as Array<unknown>).slice(1),
		);
		expect((req2.json.messages as Array<unknown>).slice(0, 1)).toEqual(
			req1.json.messages,
		);

		// Verify turn 3 (warm-up) inherited sessionId from x-session-id header for both headers and metadata.
		expect(req3.headers["x-claude-code-session-id"]).toBe(TEST_SESSION_ID);
		expect(req3.json.metadata).toEqual(req1.json.metadata);
		expect(req3.json.max_tokens).toBe(1);
		expect((req3.json.system as Array<{ text: string }>)[0].text).toContain(
			`cch=${expectedCchForWireBody(req3.rawBody)};`,
		);
	});
});
