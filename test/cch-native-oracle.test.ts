import { describe, expect, test } from "vitest";
import {
	cchHashInput,
	patchClaudeCodeCch,
	XxHash64Hasher,
	xxHash64,
} from "../src/claude-code-protocol.ts";

// cch oracle values produced by the claude-code 2.1.295 native engine.
// Byte-level hash view: every "model" key whose value is a string is emptied at
// any depth (non-string values untouched); "max_tokens", "fallbacks", and
// "fallback_credit_token" members are dropped with native comma rules (a
// trailing run of two or more excluded members keeps the preceding comma),
// then xxHash64(seed 0x4d659218e32a3268n) masked with 0xfffffn as 5 lowercase
// hex chars.
const BILLING_SDK =
	"x-anthropic-billing-header: cc_version=2.1.258.01c; cc_entrypoint=sdk-cli; cch=00000;";
const BILLING_CLI =
	"x-anthropic-billing-header: cc_version=2.1.295.8a8; cc_entrypoint=cli; cch=00000;";
const AGENT_SDK_SYSTEM_PROMPT =
	"You are a Claude agent, built on Anthropic's Claude Agent SDK.";

const ORACLES: Array<{ name: string; body: string; cch: string }> = [
	{
		name: "tools with advisor model + stream + metadata",
		cch: "98a40",
		body: JSON.stringify({
			model: "claude-sonnet-4-5",
			max_tokens: 512,
			system: [
				{ type: "text", text: BILLING_SDK },
				{ type: "text", text: AGENT_SDK_SYSTEM_PROMPT },
			],
			messages: [
				{ role: "user", content: [{ type: "text", text: "oracle b1" }] },
			],
			tools: [
				{
					name: "Bash",
					description: "run commands",
					input_schema: {
						type: "object",
						properties: { command: { type: "string" } },
						required: ["command"],
					},
					eager_input_streaming: true,
				},
				{
					type: "advisor_20260301",
					name: "advisor",
					model: "claude-opus-5-5",
					defer_loading: true,
				},
			],
			stream: true,
			metadata: {
				user_id: '{"device_id":"a","account_uuid":"b","session_id":"c"}',
			},
		}),
	},
	{
		name: "no model key + tools with model",
		cch: "76292",
		body: JSON.stringify({
			max_tokens: 64,
			system: [
				{ type: "text", text: BILLING_SDK },
				{ type: "text", text: AGENT_SDK_SYSTEM_PROMPT },
			],
			messages: [{ role: "user", content: "oracle b2" }],
			tools: [
				{
					model: "claude-opus-5-5",
					type: "advisor_20260301",
					name: "advisor",
				},
			],
		}),
	},
	{
		name: "no max_tokens + multiple tool models",
		cch: "8987c",
		body: JSON.stringify({
			model: "claude-sonnet-4-5",
			system: [{ type: "text", text: BILLING_CLI }],
			messages: [
				{ role: "user", content: "oracle b3" },
				{ role: "assistant", content: "ok" },
			],
			tools: [
				{ name: "a", model: "zz" },
				{ name: "b", model: "yy" },
				{ name: "c", description: "d" },
			],
		}),
	},
	{
		name: "nested model key inside message block (emptied at any depth)",
		cch: "6c48a",
		body: JSON.stringify({
			model: "claude-sonnet-4-5",
			max_tokens: 32,
			system: [{ type: "text", text: BILLING_CLI }],
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: "nested", model: "NESTEDSECRET" }],
				},
			],
		}),
	},
	{
		name: "fallbacks + fallback_credit_token dropped, max_tokens last",
		cch: "cafd5",
		body: JSON.stringify({
			model: "claude-sonnet-4-5",
			messages: [{ role: "user", content: "b" }],
			fallbacks: [{ model: "a" }],
			fallback_credit_token: "tok",
			system: [{ type: "text", text: BILLING_CLI }],
			tools: [{ name: "t", model: "m" }],
			max_tokens: 64,
		}),
	},
	{
		name: "numeric model value left untouched",
		cch: "7b3b5",
		body: JSON.stringify({
			model: 123,
			max_tokens: 32,
			system: [{ type: "text", text: BILLING_CLI }],
			messages: [{ role: "user", content: "c" }],
		}),
	},
	{
		name: "single trailing max_tokens removed cleanly (no dangling comma)",
		cch: "e36e6",
		body: JSON.stringify({
			model: "claude-sonnet-4-5",
			system: [{ type: "text", text: BILLING_CLI }],
			messages: [{ role: "user", content: "d" }],
			max_tokens: 64,
		}),
	},
	{
		name: "fallbacks alone in the middle",
		cch: "49455",
		body: JSON.stringify({
			model: "claude-sonnet-4-5",
			messages: [{ role: "user", content: "e" }],
			fallbacks: [{ model: "fb" }],
			system: [{ type: "text", text: BILLING_CLI }],
			max_tokens: 48,
		}),
	},
	{
		name: "two trailing excluded members keep the preceding comma",
		cch: "f780f",
		body: JSON.stringify({
			model: "claude-sonnet-4-5",
			system: [{ type: "text", text: BILLING_CLI }],
			messages: [{ role: "user", content: "f" }],
			fallbacks: [],
			max_tokens: 64,
		}),
	},
	{
		name: "three trailing excluded members keep the preceding comma",
		cch: "2c970",
		body: JSON.stringify({
			model: "claude-sonnet-4-5",
			system: [{ type: "text", text: BILLING_CLI }],
			messages: [{ role: "user", content: "g" }],
			fallbacks: [{ model: "x" }],
			fallback_credit_token: "t",
			max_tokens: 64,
		}),
	},
];

describe("patchClaudeCodeCch against native oracle values", () => {
	for (const oracle of ORACLES) {
		test(oracle.name, () => {
			const patched = patchClaudeCodeCch(oracle.body);
			const system = JSON.parse(patched).system as Array<{
				type: string;
				text: string;
			}>;
			expect(system[0].text).toContain(`cch=${oracle.cch};`);
		});
	}

	test("preserves exact wire bytes without re-serializing when patching in-place", () => {
		const raw =
			'{\n  "model": "claude-sonnet-4-5",\n  "temperature": 1.0,\n  "system": [\n    {\n      "type": "text",\n      "text": "x-anthropic-billing-header: cc_version=2.1.295.8a8; cc_entrypoint=cli; cch=00000;"\n    }\n  ],\n  "messages": [{"role": "user", "content": "cch=00000"}]\n}';
		const patched = patchClaudeCodeCch(raw);
		expect(patched).toContain('"temperature": 1.0');
		expect(patched).toContain('"content": "cch=00000"');
		expect(patched).not.toContain('cch=00000;"');
		expect(
			(JSON.parse(patched) as { system: Array<{ text: string }> }).system[0]
				.text,
		).toMatch(/cch=[0-9a-f]{5};$/u);
	});

	test("is idempotent on an already-patched native first-party header with fields after cch", () => {
		// Native 2.1.336 cli first-party main turns append prompt/turn attribution
		// after cch; re-patching such a body must return it unchanged, not reject it.
		const body = JSON.stringify({
			model: "claude-sonnet-4-5",
			system: [
				{
					type: "text",
					text: "x-anthropic-billing-header: cc_version=2.1.336.b06; cc_entrypoint=cli; cch=16462; cc_prompt_id=a0f3dbf2-69a2-4af0-a3d0-325c28366a17; cc_turn_origin=human; cc_prompt_index=1; cc_turn_index=1;",
				},
				{ type: "text", text: AGENT_SDK_SYSTEM_PROMPT },
			],
			messages: [{ role: "user", content: "x" }],
		});
		expect(patchClaudeCodeCch(body)).toBe(body);
	});

	test("falls back to canonical JSON when placeholder is unicode-escaped", () => {
		const escaped =
			'{"model":"claude-sonnet-4-5","max_tokens":32,"system":[{"type":"text","text":"x-anthropic-billing-header: cc_version=2.1.295.8a8; cc_entrypoint=cli; \\u0063ch=00000;"}],"messages":[{"role":"user","content":"d"}]}';
		const patched = patchClaudeCodeCch(escaped);
		expect(patched).toContain("cch=e36e6;");
	});

	test("handles escaped quotes and all-excluded objects in cchHashInput", () => {
		expect(cchHashInput('{"model":"a\\"b\\\\","x":1}')).toBe(
			'{"model":"","x":1}',
		);
		expect(cchHashInput('{"max_tokens":1,"fallbacks":[]}')).toBe("{}");
		expect(cchHashInput('{"max_tokens":1,"a":2}')).toBe('{"a":2}');
	});

	test("streaming XxHash64Hasher matches xxHash64 across arbitrary chunk boundaries", () => {
		const encoder = new TextEncoder();
		const seed = 0x4d659218e32a3268n;
		const payload = encoder.encode("The quick brown fox jumps over the lazy dog. ".repeat(17));
		const expected = xxHash64(payload, seed);
		for (const chunkSize of [1, 3, 7, 16, 31, 32, 33, 64, 128]) {
			const hasher = new XxHash64Hasher(seed);
			for (let offset = 0; offset < payload.length; offset += chunkSize) {
				hasher.update(payload.subarray(offset, offset + chunkSize));
			}
			expect(hasher.digest()).toBe(expected);
		}
	});

	test("rejects malformed JSON and missing or invalid billing blocks", () => {
		expect(() => patchClaudeCodeCch("not json")).toThrow(
			"Pi Black expected the Anthropic SDK to serialize a JSON object",
		);
		expect(() => patchClaudeCodeCch("[]")).toThrow(
			"Pi Black expected the Anthropic SDK to serialize a JSON object",
		);
		expect(() => patchClaudeCodeCch('{"model":"claude"}')).toThrow(
			"Pi Black OAuth request is missing the billing system block",
		);
		expect(() =>
			patchClaudeCodeCch('{"system":[{"type":"text","text":"other"}]}'),
		).toThrow("Pi Black OAuth request has an invalid billing block");
		expect(() =>
			patchClaudeCodeCch(
				'{"system":[{"type":"text","text":"x-anthropic-billing-header: bad"}]}',
			),
		).toThrow("Pi Black OAuth request has an invalid cch billing value");
	});
});
