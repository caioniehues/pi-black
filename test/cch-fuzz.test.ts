import { describe, expect, it } from "vitest";
import {
	cchHashInput,
	patchClaudeCodeCch,
	XxHash64Hasher,
	xxHash64,
} from "../src/claude-code-protocol.ts";

const CCH_SEED = 0x4d659218e32a3268n;
const EXCLUDED = new Set(["max_tokens", "fallbacks", "fallback_credit_token"]);
const ENCODER = new TextEncoder();

function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * Independent AST-level reference implementation of the native Claude Code cch
 * byte-level hash view for compact JSON.stringify output.
 */
function referenceCchView(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map((item) => referenceCchView(item)).join(",")}]`;
	}
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>);
		if (entries.length === 0) return "{}";

		// Mirror native excluded-member dropping rules:
		// - Leading/middle excluded runs are removed with their trailing comma.
		// - Single trailing excluded member removes its preceding comma.
		// - Trailing run of 2+ excluded members keeps the preceding comma.
		const keptParts: string[] = [];
		let trailingExcludedRun = 0;
		let index = 0;
		while (index < entries.length) {
			const [key, val] = entries[index];
			if (!EXCLUDED.has(key)) {
				const renderedVal =
					key === "model" && typeof val === "string"
						? '""'
						: referenceCchView(val);
				keptParts.push(`${JSON.stringify(key)}:${renderedVal}`);
				index++;
				continue;
			}
			let last = index;
			while (last + 1 < entries.length && EXCLUDED.has(entries[last + 1][0])) {
				last++;
			}
			if (last + 1 === entries.length) {
				trailingExcludedRun = last - index + 1;
			}
			index = last + 1;
		}
		if (keptParts.length === 0) return "{}";
		const trailingComma = trailingExcludedRun >= 2 ? "," : "";
		return `{${keptParts.join(",")}${trailingComma}}`;
	}
	return JSON.stringify(value);
}

const TRICKY_STRINGS = [
	"plain",
	'quote"inside',
	"slash\\end\\",
	'escaped\\"quote\\\\',
	"cch=00000",
	'"max_tokens":123',
	'"model":"decoy"',
	"emoji 🚀🔥 café 日本語",
	"line1\nline2\ttab",
	"",
];

function randomValue(rand: () => number, depth: number): unknown {
	if (depth <= 0) {
		const pick = Math.floor(rand() * 5);
		if (pick === 0) return TRICKY_STRINGS[Math.floor(rand() * TRICKY_STRINGS.length)];
		if (pick === 1) return Math.floor(rand() * 1000) - 500;
		if (pick === 2) return rand() < 0.5;
		if (pick === 3) return null;
		return 1.5;
	}
	const kind = Math.floor(rand() * 4);
	if (kind === 0) {
		const len = Math.floor(rand() * 4);
		return Array.from({ length: len }, () => randomValue(rand, depth - 1));
	}
	if (kind === 1) {
		const obj: Record<string, unknown> = {};
		const candidateKeys = [
			"a",
			"b",
			"model",
			"max_tokens",
			"fallbacks",
			"fallback_credit_token",
			"text",
			"nested",
		];
		const count = Math.floor(rand() * 6);
		for (let i = 0; i < count; i++) {
			const key = candidateKeys[Math.floor(rand() * candidateKeys.length)];
			if (key === "model" && rand() < 0.7) {
				obj[key] = TRICKY_STRINGS[Math.floor(rand() * TRICKY_STRINGS.length)];
			} else {
				obj[key] = randomValue(rand, depth - 1);
			}
		}
		return obj;
	}
	return TRICKY_STRINGS[Math.floor(rand() * TRICKY_STRINGS.length)];
}

describe("cch scanner property-based fuzz and stress suite", () => {
	it("matches the independent AST reference across 200 randomized JSON payloads", () => {
		const rand = mulberry32(0xc0ffee42);
		for (let trial = 0; trial < 200; trial++) {
			const body: Record<string, unknown> = {
				system: [
					{
						type: "text",
						text: "x-anthropic-billing-header: cc_version=2.1.336.b06; cc_entrypoint=cli; cch=00000;",
					},
				],
				messages: [
					{
						role: "user",
						content: TRICKY_STRINGS[trial % TRICKY_STRINGS.length],
					},
				],
			};
			const extraKeys = [
				"model",
				"max_tokens",
				"fallbacks",
				"fallback_credit_token",
				"tools",
				"extra",
			];
			// Randomize key insertion order.
			const shuffled = [...extraKeys].sort(() => rand() - 0.5);
			for (const key of shuffled) {
				if (rand() < 0.35) continue;
				if (key === "model") {
					body[key] =
						rand() < 0.8
							? TRICKY_STRINGS[Math.floor(rand() * TRICKY_STRINGS.length)]
							: 42;
				} else {
					body[key] = randomValue(rand, 2);
				}
			}

			const serialized = JSON.stringify(body);
			const expectedView = referenceCchView(body);
			expect(cchHashInput(serialized)).toBe(expectedView);

			const expectedCch = (
				xxHash64(ENCODER.encode(expectedView), CCH_SEED) & 0xfffffn
			)
				.toString(16)
				.padStart(5, "0");
			const patched = patchClaudeCodeCch(serialized);
			expect(patched).toContain(`cch=${expectedCch};`);
			expect(
				(JSON.parse(patched) as { system: Array<{ text: string }> }).system[0]
					.text,
			).toBe(
				`x-anthropic-billing-header: cc_version=2.1.336.b06; cc_entrypoint=cli; cch=${expectedCch};`,
			);
		}
	});

	it("matches streaming XxHash64Hasher across multi-byte UTF-8 and random chunk splits", () => {
		const rand = mulberry32(0x12345678);
		const text = "🚀 café 日本語 \\\"model\\\" cch=00000 ".repeat(97);
		const bytes = ENCODER.encode(text);
		const expected = xxHash64(bytes, CCH_SEED);

		for (let trial = 0; trial < 25; trial++) {
			const hasher = new XxHash64Hasher(CCH_SEED);
			let offset = 0;
			while (offset < bytes.length) {
				const step = Math.max(1, Math.floor(rand() * 48));
				hasher.update(bytes.subarray(offset, offset + step));
				offset += step;
			}
			expect(hasher.digest()).toBe(expected);
		}
	});

	it("patches a ~2 MB payload in place accurately and quickly", () => {
		const largeText = "0123456789abcdef".repeat(131_072); // 2 MiB
		const serialized = JSON.stringify({
			model: "claude-opus-5-5",
			max_tokens: 64_000,
			system: [
				{
					type: "text",
					text: "x-anthropic-billing-header: cc_version=2.1.336.b06; cc_entrypoint=cli; cch=00000;",
				},
			],
			messages: [{ role: "user", content: largeText }],
		});

		const start = performance.now();
		const patched = patchClaudeCodeCch(serialized);
		const elapsedMs = performance.now() - start;

		expect(patched.length).toBe(serialized.length);
		expect(patched).toMatch(/cch=[0-9a-f]{5};/u);
		expect(patched).not.toContain('cch=00000;"');
		expect(elapsedMs).toBeLessThan(2000);
	});
});
