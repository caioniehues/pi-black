import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
	Context,
	FetchFunction,
	Message,
	ProviderHeaders,
	StreamOptions,
} from "@earendil-works/pi-ai";

export const CLAUDE_CODE_VERSION = "2.1.332";
// Use interactive "cli" entrypoint rather than "sdk-cli": headless sdk-*
// entrypoints incur a ~1.8x-2.9x 5-hour subscription window multiplier
// (anthropics/claude-code#97074). Intentionally does not inherit
// process.env.CLAUDE_CODE_ENTRYPOINT so launching Pi from inside an SDK
// session never silently re-enables sdk-cli.
export const CLAUDE_CODE_ENTRYPOINT = "cli";

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const ENTRYPOINT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/u;
const CCH_PLACEHOLDER = "cch=00000";
const CCH_SEED = 0x4d659218e32a3268n;
const MASK_64 = 0xffffffffffffffffn;
const PRIME64_1 = 0x9e3779b185ebca87n;
const PRIME64_2 = 0xc2b2ae3d27d4eb4fn;
const PRIME64_3 = 0x165667b19e3779f9n;
const PRIME64_4 = 0x85ebca77c2b2ae63n;
const PRIME64_5 = 0x27d4eb2f165667c5n;
const AGENT_SDK_SYSTEM_PROMPT =
	"You are a Claude agent, built on Anthropic's Claude Agent SDK.";
const LEGACY_PI_OAUTH_SYSTEM_PROMPT =
	"You are Claude Code, Anthropic's official CLI for Claude.";
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export interface ClaudeCodeIdentity {
	deviceId: string;
	accountUuid: string;
}

export type ClaudeCodeIdentitySource =
	| ClaudeCodeIdentity
	| undefined
	| Promise<ClaudeCodeIdentity | undefined>
	| (() =>
			| ClaudeCodeIdentity
			| undefined
			| Promise<ClaudeCodeIdentity | undefined>);

interface JsonObject {
	[key: string]: unknown;
}

function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveClaudeCodeVersion(
	env: NodeJS.ProcessEnv = process.env,
): string {
	const override = env.PI_BLACK_CLAUDE_CODE_VERSION?.trim();
	return override && SEMVER_RE.test(override) ? override : CLAUDE_CODE_VERSION;
}

export function resolveClaudeCodeEntrypoint(
	env: NodeJS.ProcessEnv = process.env,
): string {
	const override = env.PI_BLACK_CLAUDE_CODE_ENTRYPOINT?.trim();
	return override && ENTRYPOINT_RE.test(override)
		? override
		: CLAUDE_CODE_ENTRYPOINT;
}

function rotateLeft(value: bigint, bits: bigint): bigint {
	const normalized = value & MASK_64;
	return ((normalized << bits) | (normalized >> (64n - bits))) & MASK_64;
}

function readUint32LE(bytes: Uint8Array, offset: number): bigint {
	return BigInt(
		(bytes[offset] |
			(bytes[offset + 1] << 8) |
			(bytes[offset + 2] << 16) |
			(bytes[offset + 3] << 24)) >>>
			0,
	);
}

function readUint64LE(bytes: Uint8Array, offset: number): bigint {
	return readUint32LE(bytes, offset) | (readUint32LE(bytes, offset + 4) << 32n);
}

function round(accumulator: bigint, input: bigint): bigint {
	const mixed = (accumulator + input * PRIME64_2) & MASK_64;
	return (rotateLeft(mixed, 31n) * PRIME64_1) & MASK_64;
}

function mergeRound(accumulator: bigint, value: bigint): bigint {
	return ((accumulator ^ round(0n, value)) * PRIME64_1 + PRIME64_4) & MASK_64;
}

export class XxHash64Hasher {
	private readonly seed: bigint;
	private v1: bigint;
	private v2: bigint;
	private v3: bigint;
	private v4: bigint;
	private totalLength = 0n;
	private readonly buffer = new Uint8Array(32);
	private buffered = 0;

	constructor(seed = 0n) {
		this.seed = seed & MASK_64;
		this.v1 = (this.seed + PRIME64_1 + PRIME64_2) & MASK_64;
		this.v2 = (this.seed + PRIME64_2) & MASK_64;
		this.v3 = this.seed;
		this.v4 = (this.seed - PRIME64_1) & MASK_64;
	}

	update(chunk: Uint8Array): this {
		if (chunk.length === 0) return this;
		this.totalLength += BigInt(chunk.length);
		let offset = 0;

		if (this.buffered > 0) {
			const fill = Math.min(32 - this.buffered, chunk.length);
			this.buffer.set(chunk.subarray(0, fill), this.buffered);
			this.buffered += fill;
			offset += fill;
			if (this.buffered === 32) {
				this.v1 = round(this.v1, readUint64LE(this.buffer, 0));
				this.v2 = round(this.v2, readUint64LE(this.buffer, 8));
				this.v3 = round(this.v3, readUint64LE(this.buffer, 16));
				this.v4 = round(this.v4, readUint64LE(this.buffer, 24));
				this.buffered = 0;
			}
		}

		while (offset <= chunk.length - 32) {
			this.v1 = round(this.v1, readUint64LE(chunk, offset));
			this.v2 = round(this.v2, readUint64LE(chunk, offset + 8));
			this.v3 = round(this.v3, readUint64LE(chunk, offset + 16));
			this.v4 = round(this.v4, readUint64LE(chunk, offset + 24));
			offset += 32;
		}

		if (offset < chunk.length) {
			const remaining = chunk.length - offset;
			this.buffer.set(chunk.subarray(offset), 0);
			this.buffered = remaining;
		}

		return this;
	}

	digest(): bigint {
		let hash: bigint;
		if (this.totalLength >= 32n) {
			hash =
				(rotateLeft(this.v1, 1n) +
					rotateLeft(this.v2, 7n) +
					rotateLeft(this.v3, 12n) +
					rotateLeft(this.v4, 18n)) &
				MASK_64;
			hash = mergeRound(hash, this.v1);
			hash = mergeRound(hash, this.v2);
			hash = mergeRound(hash, this.v3);
			hash = mergeRound(hash, this.v4);
		} else {
			hash = (this.seed + PRIME64_5) & MASK_64;
		}

		hash = (hash + this.totalLength) & MASK_64;
		let offset = 0;
		while (offset <= this.buffered - 8) {
			const lane = round(0n, readUint64LE(this.buffer, offset));
			hash = (rotateLeft(hash ^ lane, 27n) * PRIME64_1 + PRIME64_4) & MASK_64;
			offset += 8;
		}
		if (offset <= this.buffered - 4) {
			hash ^= readUint32LE(this.buffer, offset) * PRIME64_1;
			hash = (rotateLeft(hash, 23n) * PRIME64_2 + PRIME64_3) & MASK_64;
			offset += 4;
		}
		while (offset < this.buffered) {
			hash ^= BigInt(this.buffer[offset]) * PRIME64_5;
			hash = (rotateLeft(hash, 11n) * PRIME64_1) & MASK_64;
			offset++;
		}

		hash ^= hash >> 33n;
		hash = (hash * PRIME64_2) & MASK_64;
		hash ^= hash >> 29n;
		hash = (hash * PRIME64_3) & MASK_64;
		hash ^= hash >> 32n;
		return hash & MASK_64;
	}
}

export function xxHash64(bytes: Uint8Array, seed = 0n): bigint {
	return new XxHash64Hasher(seed).update(bytes).digest();
}

function firstUserPrompt(messages: Message[]): string {
	for (const message of messages) {
		if (message.role !== "user") continue;
		if (typeof message.content === "string") return message.content;
		return message.content
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("");
	}
	return "";
}

function bytesToHex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
		"",
	);
}

export async function claudeCodeVersionFingerprint(
	messages: Message[],
	version = resolveClaudeCodeVersion(),
): Promise<string> {
	const prompt = firstUserPrompt(messages);
	const selected = [4, 7, 20].map((index) => prompt[index] || "0").join("");
	const input = TEXT_ENCODER.encode(`59cf53e54c78${selected}${version}`);
	const digest = await crypto.subtle.digest("SHA-256", input);
	return bytesToHex(new Uint8Array(digest)).slice(0, 3);
}

export async function buildClaudeCodeBillingHeader(
	messages: Message[],
	version = resolveClaudeCodeVersion(),
	entrypoint = resolveClaudeCodeEntrypoint(),
): Promise<string> {
	const fingerprint = await claudeCodeVersionFingerprint(messages, version);
	return `x-anthropic-billing-header: cc_version=${version}.${fingerprint}; cc_entrypoint=${entrypoint}; ${CCH_PLACEHOLDER};`;
}

export function parseClaudeCodeIdentity(
	value: unknown,
): ClaudeCodeIdentity | undefined {
	if (
		!isObject(value) ||
		typeof value.userID !== "string" ||
		!isObject(value.oauthAccount)
	)
		return undefined;
	const accountUuid = value.oauthAccount.accountUuid;
	if (!/^[0-9a-f]{64}$/u.test(value.userID) || typeof accountUuid !== "string")
		return undefined;
	if (
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
			accountUuid,
		)
	) {
		return undefined;
	}
	return { deviceId: value.userID, accountUuid };
}

export async function discoverClaudeCodeIdentity(
	env: NodeJS.ProcessEnv = process.env,
	configPath?: string,
): Promise<ClaudeCodeIdentity | undefined> {
	const deviceId = env.CLAUDE_CODE_DEVICE_ID;
	const accountUuid = env.CLAUDE_CODE_ACCOUNT_UUID;
	if (deviceId && accountUuid) {
		const fromEnvironment = parseClaudeCodeIdentity({
			userID: deviceId,
			oauthAccount: { accountUuid },
		});
		if (fromEnvironment) return fromEnvironment;
	}

	const path =
		configPath ?? join(env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json");
	try {
		return parseClaudeCodeIdentity(JSON.parse(await readFile(path, "utf8")));
	} catch {
		return undefined;
	}
}

export function createIdentityResolver(
	env: NodeJS.ProcessEnv = process.env,
	configPath?: string,
): () => Promise<ClaudeCodeIdentity | undefined> {
	let cachedPath: string | undefined;
	let cachedMtimeMs: number | undefined;
	let cachedSize: number | undefined;
	let cachedIdentity: ClaudeCodeIdentity | undefined;

	return async () => {
		const deviceId = env.CLAUDE_CODE_DEVICE_ID;
		const accountUuid = env.CLAUDE_CODE_ACCOUNT_UUID;
		if (deviceId && accountUuid) {
			const fromEnvironment = parseClaudeCodeIdentity({
				userID: deviceId,
				oauthAccount: { accountUuid },
			});
			if (fromEnvironment) return fromEnvironment;
		}

		const path =
			configPath ?? join(env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json");
		try {
			const info = await stat(path);
			if (
				path === cachedPath &&
				info.mtimeMs === cachedMtimeMs &&
				info.size === cachedSize
			) {
				return cachedIdentity;
			}
			const parsed = parseClaudeCodeIdentity(
				JSON.parse(await readFile(path, "utf8")),
			);
			cachedPath = path;
			cachedMtimeMs = info.mtimeMs;
			cachedSize = info.size;
			cachedIdentity = parsed;
			return parsed;
		} catch {
			cachedPath = undefined;
			cachedMtimeMs = undefined;
			cachedSize = undefined;
			cachedIdentity = undefined;
			return undefined;
		}
	};
}

async function resolveIdentity(
	source: ClaudeCodeIdentitySource,
): Promise<ClaudeCodeIdentity | undefined> {
	return typeof source === "function" ? await source() : await source;
}

export async function transformClaudeCodePayload(
	payload: unknown,
	context: Context,
	sessionId: string | undefined,
	identity: ClaudeCodeIdentity | undefined,
): Promise<JsonObject> {
	if (!isObject(payload))
		throw new Error("Pi Black expected an Anthropic JSON request object");
	const existingSystem = Array.isArray(payload.system) ? payload.system : [];
	const firstSystemText = isObject(existingSystem[0])
		? existingSystem[0].text
		: undefined;
	const secondSystemText = isObject(existingSystem[1])
		? existingSystem[1].text
		: undefined;
	const remainingSystem =
		typeof firstSystemText === "string" &&
		firstSystemText.startsWith("x-anthropic-billing-header: ") &&
		secondSystemText === AGENT_SDK_SYSTEM_PROMPT
			? existingSystem.slice(2)
			: firstSystemText === LEGACY_PI_OAUTH_SYSTEM_PROMPT
				? existingSystem.slice(1)
				: existingSystem;
	const billingHeader = await buildClaudeCodeBillingHeader(context.messages);
	const transformed: JsonObject = {
		...payload,
		system: [
			{ type: "text", text: billingHeader },
			{ type: "text", text: AGENT_SDK_SYSTEM_PROMPT },
			...remainingSystem,
		],
	};
	if (identity && sessionId) {
		transformed.metadata = {
			user_id: JSON.stringify({
				device_id: identity.deviceId,
				account_uuid: identity.accountUuid,
				session_id: sessionId,
			}),
		};
	}
	return transformed;
}

const CCH_EXCLUDED_KEYS = new Set([
	'"max_tokens"',
	'"fallbacks"',
	'"fallback_credit_token"',
]);

interface CchEdit {
	start: number;
	end: number;
}

interface CchScanResult {
	edits: CchEdit[];
	billingTextSpan: [number, number] | undefined;
}

// Byte-level hash view matching the claude-code native engine (validated against
// claude-code 2.1.220-2.1.295 wire samples): every "model" key whose value is a
// string is emptied at any depth; max_tokens/fallbacks/fallback_credit_token
// members are dropped from the view with the native comma rules (a trailing run
// of two or more excluded members keeps the preceding comma). Everything else
// stays byte-identical, so unusual escapes or number spellings never change the
// hash. Also locates the raw string span of root `system[0].text` so patching
// can replace the placeholder in-place without full-body JSON.parse/stringify.
function scanCchBody(body: string, requireRootObject = false): CchScanResult {
	const edits: CchEdit[] = [];
	let billingTextSpan: [number, number] | undefined;
	let pos = 0;

	const skipWhitespace = () => {
		while (pos < body.length && " \t\r\n".includes(body[pos])) pos++;
	};
	const consume = (character: string) => {
		if (body[pos] === character) {
			pos++;
			return true;
		}
		return false;
	};
	const parseString = (): [number, number] => {
		const start = pos;
		if (body[pos] !== '"')
			throw new Error("Pi Black cch input expected a JSON string");
		pos++;
		while (pos < body.length) {
			if (body[pos] === "\\") pos += 2;
			else if (body[pos] === '"') {
				pos++;
				return [start, pos];
			} else pos++;
		}
		throw new Error("Pi Black cch input has an unterminated JSON string");
	};
	const parseValue = (
		collect: boolean,
		trackBillingSystemArray = false,
	): void => {
		skipWhitespace();
		if (body[pos] === "{") {
			parseObject(collect, false, false);
			return;
		}
		if (body[pos] === "[") {
			pos++;
			skipWhitespace();
			if (consume("]")) return;
			let elementIndex = 0;
			for (;;) {
				skipWhitespace();
				if (trackBillingSystemArray && elementIndex === 0 && body[pos] === "{")
					parseObject(collect, false, true);
				else parseValue(collect, false);
				elementIndex++;
				skipWhitespace();
				if (consume(",")) continue;
				if (consume("]")) return;
				throw new Error("Pi Black cch input has invalid array syntax");
			}
		}
		if (body[pos] === '"') {
			parseString();
			return;
		}
		const start = pos;
		while (pos < body.length && !",}] \t\r\n".includes(body[pos])) pos++;
		if (pos === start)
			throw new Error("Pi Black cch input has an invalid JSON value");
	};
	function parseObject(
		collect: boolean,
		isRoot: boolean,
		isBillingBlock: boolean,
	): void {
		pos++;
		skipWhitespace();
		if (consume("}")) return;
		const members: Array<{
			start: number;
			end: number;
			commaBefore: number;
			commaAfter: number;
			excluded: boolean;
		}> = [];
		let commaBefore = -1;
		for (;;) {
			skipWhitespace();
			const memberStart = pos;
			const [keyStart, keyEnd] = parseString();
			skipWhitespace();
			if (!consume(":"))
				throw new Error("Pi Black cch input is missing an object colon");
			skipWhitespace();
			const key = body.slice(keyStart, keyEnd);
			const excluded = collect && CCH_EXCLUDED_KEYS.has(key);
			if (collect && key === '"model"' && body[pos] === '"') {
				const [valueStart, valueEnd] = parseString();
				edits.push({ start: valueStart + 1, end: valueEnd - 1 });
			} else if (isBillingBlock && key === '"text"' && body[pos] === '"') {
				const [valueStart, valueEnd] = parseString();
				billingTextSpan = [valueStart, valueEnd];
			} else {
				const isRootSystem = isRoot && key === '"system"';
				if (isRootSystem) billingTextSpan = undefined;
				parseValue(collect && !excluded, isRootSystem);
			}
			const memberEnd = pos;
			skipWhitespace();
			let commaAfter = -1;
			if (consume(",")) commaAfter = pos - 1;
			members.push({
				start: memberStart,
				end: memberEnd,
				commaBefore,
				commaAfter,
				excluded,
			});
			if (commaAfter >= 0) {
				commaBefore = commaAfter;
				continue;
			}
			if (!consume("}"))
				throw new Error("Pi Black cch input is missing an object end");
			break;
		}
		if (collect) {
			let index = 0;
			while (index < members.length) {
				if (!members[index].excluded) {
					index++;
					continue;
				}
				let last = index;
				while (last + 1 < members.length && members[last + 1].excluded) last++;
				if (last + 1 < members.length)
					edits.push({
						start: members[index].start,
						end: members[last].commaAfter + 1,
					});
				else if (index > 0 && last > index)
					edits.push({ start: members[index].start, end: members[last].end });
				else if (index > 0)
					edits.push({
						start: members[index].commaBefore,
						end: members[last].end,
					});
				else edits.push({ start: members[index].start, end: members[last].end });
				index = last + 1;
			}
		}
	}

	skipWhitespace();
	if (body[pos] === "{") parseObject(true, true, false);
	else if (requireRootObject)
		throw new Error("Pi Black cch input root is not a JSON object");
	else parseValue(true, false);
	skipWhitespace();
	if (pos !== body.length)
		throw new Error("Pi Black cch input has trailing JSON data");
	edits.sort((a, b) => a.start - b.start);
	return { edits, billingTextSpan };
}

function hashBodyWithEdits(body: string, edits: CchEdit[]): string {
	const hasher = new XxHash64Hasher(CCH_SEED);
	let cursor = 0;
	for (const edit of edits) {
		if (edit.start > cursor)
			hasher.update(TEXT_ENCODER.encode(body.slice(cursor, edit.start)));
		cursor = edit.end;
	}
	if (cursor < body.length)
		hasher.update(TEXT_ENCODER.encode(body.slice(cursor)));
	return (hasher.digest() & 0xfffffn).toString(16).padStart(5, "0");
}

export function cchHashInput(body: string): string {
	const { edits } = scanCchBody(body);
	let normalized = "";
	let cursor = 0;
	for (const edit of edits) {
		normalized += body.slice(cursor, edit.start);
		cursor = edit.end;
	}
	return normalized + body.slice(cursor);
}

export function patchClaudeCodeCch(serializedBody: string): string {
	let scan: CchScanResult;
	try {
		scan = scanCchBody(serializedBody, true);
	} catch {
		throw new Error(
			"Pi Black expected the Anthropic SDK to serialize a JSON object",
		);
	}

	if (!scan.billingTextSpan) {
		throw new Error(
			"Pi Black OAuth request is missing the billing system block",
		);
	}

	const rawBilling = serializedBody.slice(
		scan.billingTextSpan[0],
		scan.billingTextSpan[1],
	);
	let billingText: string;
	try {
		const parsed = JSON.parse(rawBilling);
		if (typeof parsed !== "string") throw new Error("not a string");
		billingText = parsed;
	} catch {
		throw new Error(
			"Pi Black expected the Anthropic SDK to serialize a JSON object",
		);
	}

	if (!billingText.startsWith("x-anthropic-billing-header: ")) {
		throw new Error("Pi Black OAuth request has an invalid billing block");
	}
	if (!billingText.includes(CCH_PLACEHOLDER)) {
		if (/; cch=[0-9a-f]{5};$/u.test(billingText)) return serializedBody;
		throw new Error("Pi Black OAuth request has an invalid cch billing value");
	}

	const placeholderOffset = rawBilling.indexOf(CCH_PLACEHOLDER);
	if (placeholderOffset >= 0) {
		const cch = hashBodyWithEdits(serializedBody, scan.edits);
		const start = scan.billingTextSpan[0] + placeholderOffset;
		return `${serializedBody.slice(0, start)}cch=${cch}${serializedBody.slice(start + CCH_PLACEHOLDER.length)}`;
	}

	// Fallback when cch=00000 was unicode-escaped inside system[0].text.
	const body = JSON.parse(serializedBody) as JsonObject;
	const canonical = JSON.stringify(body);
	const canonicalScan = scanCchBody(canonical, true);
	const cch = hashBodyWithEdits(canonical, canonicalScan.edits);
	(body.system as Array<JsonObject>)[0].text = billingText.replace(
		CCH_PLACEHOLDER,
		`cch=${cch}`,
	);
	return JSON.stringify(body);
}

function requestHeaders(
	input: Parameters<FetchFunction>[0],
	init?: RequestInit,
): Headers {
	const headers = new Headers(
		input instanceof Request ? input.headers : undefined,
	);
	if (init?.headers) {
		for (const [name, value] of new Headers(init.headers))
			headers.set(name, value);
	}
	return headers;
}

function decodeRequestBody(
	body: BodyInit | null | undefined,
): string | undefined {
	if (typeof body === "string") return body;
	if (body instanceof ArrayBuffer) return TEXT_DECODER.decode(body);
	if (ArrayBuffer.isView(body)) return TEXT_DECODER.decode(body);
	return undefined;
}

export function createClaudeCodeFetch(
	fetchImplementation: FetchFunction,
): FetchFunction {
	return async (input, init) => {
		const headers = requestHeaders(input, init);
		if (!headers.has("x-client-request-id"))
			headers.set("x-client-request-id", crypto.randomUUID());

		const decodedBody = decodeRequestBody(init?.body);
		if (decodedBody !== undefined) {
			return fetchImplementation(input, {
				...init,
				headers,
				body: patchClaudeCodeCch(decodedBody),
			});
		}
		if (input instanceof Request) {
			const body = await input.clone().text();
			const request = new Request(input, {
				headers,
				body: patchClaudeCodeCch(body),
			});
			return fetchImplementation(request);
		}
		throw new Error(
			"Pi Black OAuth request body is not available for cch patching",
		);
	};
}

export function claudeCodeHeaders(
	sessionId: string | undefined,
	version = resolveClaudeCodeVersion(),
	entrypoint = resolveClaudeCodeEntrypoint(),
): ProviderHeaders {
	return {
		"user-agent": `claude-cli/${version} (external, ${entrypoint})`,
		"x-app": "cli",
		...(sessionId ? { "x-claude-code-session-id": sessionId } : {}),
	};
}

function mergeHeadersCaseInsensitive(
	base: ProviderHeaders | undefined,
	overrides: ProviderHeaders,
): ProviderHeaders {
	const overrideKeys = new Set(
		Object.keys(overrides).map((key) => key.toLowerCase()),
	);
	const merged: ProviderHeaders = {};
	if (base) {
		for (const [key, value] of Object.entries(base)) {
			if (!overrideKeys.has(key.toLowerCase())) merged[key] = value;
		}
	}
	return { ...merged, ...overrides };
}

export function isAnthropicOAuthToken(apiKey: string | undefined): boolean {
	return apiKey?.includes("sk-ant-oat") === true;
}

export function mergeClaudeCodeOptions<T extends StreamOptions>(
	options: T,
	context: Context,
	identity: ClaudeCodeIdentitySource,
): T {
	const originalOnPayload = options.onPayload;
	const transport = options.fetch ?? globalThis.fetch;
	return {
		...options,
		headers: mergeHeadersCaseInsensitive(
			options.headers,
			claudeCodeHeaders(options.sessionId),
		),
		fetch: createClaudeCodeFetch(transport),
		onPayload: async (payload, model) => {
			const prior = await originalOnPayload?.(payload, model);
			return transformClaudeCodePayload(
				prior ?? payload,
				context,
				options.sessionId,
				await resolveIdentity(identity),
			);
		},
	};
}
