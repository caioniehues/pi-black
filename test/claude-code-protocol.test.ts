import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context, Message } from "@earendil-works/pi-ai";
import type { JsonObject } from "../src/utils.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildClaudeCodeBillingHeader,
	CLAUDE_CODE_ENTRYPOINT,
	CLAUDE_CODE_VERSION,
	claudeCodeHeaders,
	claudeCodeVersionFingerprint,
	createClaudeCodeFetch,
	createIdentityResolver,
	parseClaudeCodeIdentity,
	patchClaudeCodeCch,
	resolveClaudeCodeEntrypoint,
	resolveClaudeCodeVersion,
	transformClaudeCodePayload,
	xxHash64,
} from "../src/claude-code-protocol.ts";

const encoder = new TextEncoder();
const temporaryDirectories: string[] = [];
const promptMessages = (prompt: string): Message[] => [
	{ role: "user", content: prompt, timestamp: 1 },
];
const context = (prompt: string): Context => ({
	messages: promptMessages(prompt),
});
const deviceId = "f".repeat(64);
const accountUuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

afterEach(async () => {
	await Promise.all(
		temporaryDirectories
			.splice(0)
			.map((path) => rm(path, { recursive: true, force: true })),
	);
});

describe("Claude Code protocol", () => {
	it("implements standard XXH64 vectors", () => {
		expect(xxHash64(encoder.encode("")).toString(16)).toBe("ef46db3751d8e999");
		expect(xxHash64(encoder.encode("hello")).toString(16)).toBe(
			"26c7827d889f6da3",
		);
	});

	it("reproduces the recovered cc_version prompt fingerprint", async () => {
		expect(
			await claudeCodeVersionFingerprint(
				promptMessages("Reply with exactly: PROBE_OK"),
				"2.1.332",
			),
		).toBe("bc5");
		expect(
			await claudeCodeVersionFingerprint(
				promptMessages("Reply with exactly: PROBE_OK"),
				"2.1.335",
			),
		).toBe("70b");
		expect(
			await claudeCodeVersionFingerprint(
				promptMessages("Reply with exactly: PROBE_OK"),
			),
		).toBe("b06");
		expect(
			await buildClaudeCodeBillingHeader(
				promptMessages("Reply with exactly: PROBE_OK"),
				undefined,
				undefined,
				{ PI_BLACK_BILLING_ATTRIBUTION: "0" },
			),
		).toBe(
			`x-anthropic-billing-header: cc_version=${CLAUDE_CODE_VERSION}.b06; cc_entrypoint=cli; cch=00000;`,
		);
		// Default: append native cli first-party per-turn attribution after cch.
		expect(
			await buildClaudeCodeBillingHeader(
				promptMessages("Reply with exactly: PROBE_OK"),
				undefined,
				undefined,
				{},
			),
		).toMatch(
			new RegExp(
				`^x-anthropic-billing-header: cc_version=${CLAUDE_CODE_VERSION}\\.b06; cc_entrypoint=cli; cch=00000; cc_prompt_id=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}; cc_turn_origin=human; cc_prompt_index=1; cc_turn_index=1;$`,
			),
		);
	});

	it("counts human prompts without counting tool-result continuations", async () => {
		const messages: Array<Message | JsonObject> = [
			{ role: "user", content: "Take a screenshot", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "tool-1", name: "screenshot", input: {} }],
				timestamp: 2,
			},
			{
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "tool-1", content: "done" }],
				timestamp: 3,
			},
		];
		expect(
			await buildClaudeCodeBillingHeader(messages, undefined, undefined, {}),
		).toMatch(/cc_prompt_index=1; cc_turn_index=1;$/u);

		messages.push({ role: "user", content: "Now summarize it", timestamp: 4 });
		expect(
			await buildClaudeCodeBillingHeader(messages, undefined, undefined, {}),
		).toMatch(/cc_prompt_index=2; cc_turn_index=2;$/u);
	});

	it("discovers and validates identity from Claude Code state without exposing it", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-black-"));
		temporaryDirectories.push(root);
		const path = join(root, ".claude.json");
		await writeFile(
			path,
			JSON.stringify({ userID: deviceId, oauthAccount: { accountUuid } }),
		);

		expect(await createIdentityResolver({}, path)()).toEqual({
			deviceId,
			accountUuid,
		});
		expect(
			parseClaudeCodeIdentity({ userID: "bad", oauthAccount: { accountUuid } }),
		).toBeUndefined();
	});

	it("builds billing and Agent SDK blocks first and adds discovered identity", async () => {
		const payload = await transformClaudeCodePayload(
			{
				model: "claude-opus-5",
				messages: [],
				max_tokens: 64000,
				stream: true,
				system: [
					{
						type: "text",
						text: "You are Claude Code, Anthropic's official CLI for Claude.",
					},
					{
						type: "text",
						text: "Pi system",
						cache_control: { type: "ephemeral" },
					},
				],
			},
			context("Reply with exactly: PROBE_OK"),
			"11111111-2222-4333-8444-555555555555",
			{ deviceId, accountUuid },
		);
		const system = payload.system as Array<Record<string, unknown>>;
		expect(system[0].type).toBe("text");
		expect(system[0].text as string).toMatch(
			/ cc_prompt_id=[0-9a-f-]{36}; cc_turn_origin=human; cc_prompt_index=\d+; cc_turn_index=\d+;$/,
		);
		expect(
			(system[0].text as string).startsWith(
				`x-anthropic-billing-header: cc_version=${CLAUDE_CODE_VERSION}.b06; cc_entrypoint=cli; cch=00000;`,
			),
		).toBe(true);
		expect(system[1]).toEqual({
			type: "text",
			text: "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
		});
		expect(system[2]).toEqual({
			type: "text",
			text: "Pi system",
			cache_control: { type: "ephemeral" },
		});
		expect(payload.metadata).toEqual({
			user_id: JSON.stringify({
				device_id: deviceId,
				account_uuid: accountUuid,
				session_id: "11111111-2222-4333-8444-555555555555",
			}),
		});
	});

	it("does not duplicate blocks when the retained source patch is also present", async () => {
		const first = await transformClaudeCodePayload(
			{
				model: "claude-opus-5",
				messages: [],
				max_tokens: 1,
				stream: true,
				system: [{ type: "text", text: "Pi system" }],
			},
			context("hello"),
			undefined,
			undefined,
		);
		const second = await transformClaudeCodePayload(
			first,
			context("hello"),
			undefined,
			undefined,
		);
		// Billing block carries a fresh cc_prompt_id per build; the rest is stable
		// and must not be duplicated by the retained-source path.
		expect((second.system as unknown[]).slice(1)).toEqual(
			(first.system as unknown[]).slice(1),
		);
		expect((second.system as Array<{ text: string }>)[0].text).toMatch(
			/^x-anthropic-billing-header: .* cc_prompt_id=[0-9a-f-]{36}; /,
		);
	});

	it("omits identity metadata when Claude Code state is unavailable", async () => {
		const payload = await transformClaudeCodePayload(
			{ model: "claude-opus-5", messages: [], max_tokens: 1, stream: true },
			context("hello"),
			"11111111-2222-4333-8444-555555555555",
			undefined,
		);
		expect(payload).not.toHaveProperty("metadata");
	});

	it("reproduces the recovered normalized-body checksum", () => {
		const body =
			'{"model":"claude-opus-5","messages":[{"role":"user","content":"A"}],"max_tokens":64000,"stream":true,"system":[{"type":"text","text":"x-anthropic-billing-header: cc_version=2.1.224.000; cc_entrypoint=sdk-cli; cch=00000;"}]}';
		expect(patchClaudeCodeCch(body)).toContain("cch=7ba34");
	});

	it("patches only the first billing block despite placeholder and nested-field collisions", () => {
		const body = {
			model: "claude-opus-5",
			messages: [
				{
					role: "user",
					content: "cch=00000",
					model: "nested-model",
					max_tokens: 7,
				},
			],
			max_tokens: 64000,
			stream: true,
			system: [
				{
					type: "text",
					text: "x-anthropic-billing-header: cc_version=2.1.224.000; cc_entrypoint=sdk-cli; cch=00000;",
				},
				{ type: "text", text: "fake cch=00000" },
			],
			tools: [
				{
					name: "probe",
					description: "model max_tokens cch=00000",
					input_schema: { type: "object" },
				},
			],
		};
		const patched = JSON.parse(
			patchClaudeCodeCch(JSON.stringify(body)),
		) as typeof body;
		expect(patched.system[0].text).toMatch(/cch=[0-9a-f]{5};$/u);
		expect(patched.system[0].text).not.toContain("cch=00000");
		expect(patched.messages[0]).toEqual(body.messages[0]);
		expect(patched.system[1]).toEqual(body.system[1]);
		expect(patched.tools).toEqual(body.tools);
	});

	it("leaves an already patched billing value unchanged", () => {
		const body = JSON.stringify({
			model: "claude-opus-5",
			messages: [],
			max_tokens: 1,
			stream: true,
			system: [
				{
					type: "text",
					text: "x-anthropic-billing-header: cc_version=2.1.224.000; cc_entrypoint=sdk-cli; cch=abc12;",
				},
			],
		});
		expect(patchClaudeCodeCch(body)).toBe(body);
	});

	it("patches the final SDK body and generates a request UUID", async () => {
		const body = JSON.stringify({
			model: "claude-opus-5",
			messages: [],
			max_tokens: 1,
			stream: true,
			system: [
				{
					type: "text",
					text: "x-anthropic-billing-header: cc_version=2.1.224.000; cc_entrypoint=sdk-cli; cch=00000;",
				},
			],
		});
		const transport = vi.fn<typeof fetch>(
			async () => new Response(null, { status: 200 }),
		);
		await createClaudeCodeFetch(transport)(
			"https://api.anthropic.com/v1/messages",
			{
				method: "POST",
				headers: { authorization: "Bearer secret" },
				body,
			},
		);

		const [, init] = transport.mock.calls[0];
		expect(String(init?.body)).toMatch(/cch=[0-9a-f]{5}/u);
		const headers = new Headers(init?.headers);
		expect(headers.get("x-client-request-id")).toMatch(/^[0-9a-f-]{36}$/u);
		expect(headers.get("authorization")).toBe("Bearer secret");
	});

	it("patches Uint8Array and ArrayBuffer request bodies", async () => {
		const body = JSON.stringify({
			model: "claude-opus-5",
			messages: [],
			max_tokens: 1,
			stream: true,
			system: [
				{
					type: "text",
					text: "x-anthropic-billing-header: cc_version=2.1.224.000; cc_entrypoint=sdk-cli; cch=00000;",
				},
			],
		});
		const encoded = encoder.encode(body);
		const transport = vi.fn<typeof fetch>(
			async () => new Response(null, { status: 200 }),
		);
		const wrapped = createClaudeCodeFetch(transport);
		await wrapped("https://api.anthropic.com/v1/messages", {
			method: "POST",
			body: encoded,
		});
		await wrapped("https://api.anthropic.com/v1/messages", {
			method: "POST",
			body: encoded.buffer.slice(
				encoded.byteOffset,
				encoded.byteOffset + encoded.byteLength,
			),
		});

		expect(String(transport.mock.calls[0][1]?.body)).toMatch(/cch=[0-9a-f]{5}/u);
		expect(String(transport.mock.calls[1][1]?.body)).toMatch(/cch=[0-9a-f]{5}/u);
	});

	it("re-discovers identity when Claude Code state appears or changes", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-black-"));
		temporaryDirectories.push(root);
		const path = join(root, ".claude.json");
		const resolve = createIdentityResolver({}, path);

		expect(await resolve()).toBeUndefined();

		await writeFile(
			path,
			JSON.stringify({ userID: deviceId, oauthAccount: { accountUuid } }),
		);
		expect(await resolve()).toEqual({ deviceId, accountUuid });

		const nextDeviceId = "a".repeat(64);
		await writeFile(
			path,
			JSON.stringify({
				userID: nextDeviceId,
				oauthAccount: { accountUuid },
				extra: "force-size-change",
			}),
		);
		expect(await resolve()).toEqual({ deviceId: nextDeviceId, accountUuid });
	});

	it("supports validated Claude Code version and entrypoint overrides", () => {
		expect(resolveClaudeCodeVersion({})).toBe(CLAUDE_CODE_VERSION);
		expect(
			resolveClaudeCodeVersion({ PI_BLACK_CLAUDE_CODE_VERSION: "2.2.0" }),
		).toBe("2.2.0");
		expect(
			resolveClaudeCodeVersion({ PI_BLACK_CLAUDE_CODE_VERSION: "bad;header" }),
		).toBe(CLAUDE_CODE_VERSION);

		expect(resolveClaudeCodeEntrypoint({})).toBe(CLAUDE_CODE_ENTRYPOINT);
		expect(CLAUDE_CODE_ENTRYPOINT).toBe("cli");
		expect(
			resolveClaudeCodeEntrypoint({ CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }),
		).toBe("cli");
		expect(
			resolveClaudeCodeEntrypoint({ PI_BLACK_CLAUDE_CODE_ENTRYPOINT: "pi-black" }),
		).toBe("pi-black");
		expect(
			resolveClaudeCodeEntrypoint({
				PI_BLACK_CLAUDE_CODE_ENTRYPOINT: "INVALID SPACE",
			}),
		).toBe(CLAUDE_CODE_ENTRYPOINT);

		expect(claudeCodeHeaders("sess", "2.2.0", "pi-black")).toEqual({
			"user-agent": "claude-cli/2.2.0 (external, pi-black)",
			"x-app": "cli",
			"x-claude-code-session-id": "sess",
		});
	});

	it("preserves string system prompts, metadata fields, and derives cc_version from payload messages", async () => {
		const payload = await transformClaudeCodePayload(
			{
				model: "claude-opus-5-5",
				system: "Plain string system prompt",
				messages: [
					{ role: "user", content: "   " },
					{
						role: "user",
						content: [{ type: "text", text: "Reply with exactly: PROBE_OK" }],
					},
				],
				max_tokens: 128,
				stream: true,
				metadata: { custom_tag: "keep-me" },
			},
			context("Different fallback prompt"),
			"11111111-2222-4333-8444-555555555555",
			{ deviceId, accountUuid },
		);
		const system = payload.system as Array<{ type: string; text: string }>;
		expect(system[0].text).toMatch(
			/ cc_prompt_id=[0-9a-f-]{36}; cc_turn_origin=human; cc_prompt_index=\d+; cc_turn_index=\d+;$/,
		);
		expect(
			system[0].text.startsWith(
				`x-anthropic-billing-header: cc_version=${CLAUDE_CODE_VERSION}.b06; cc_entrypoint=cli; cch=00000;`,
			),
		).toBe(true);
		expect(system[2]).toEqual({
			type: "text",
			text: "Plain string system prompt",
		});
		expect(payload.metadata).toEqual({
			custom_tag: "keep-me",
			user_id: JSON.stringify({
				device_id: deviceId,
				account_uuid: accountUuid,
				session_id: "11111111-2222-4333-8444-555555555555",
			}),
		});
	});
});
