import { createHash } from "node:crypto";
import {
	ensureHeaderBeta,
	isDisabledFlag,
	isObject,
	type JsonObject,
} from "./utils.ts";

export const FILES_API_BETA = "files-api-2025-04-14";
export const FILES_API_ENTRY_TYPE = "pi-black:files-api";
const DEFAULT_MIN_OFFLOAD_BYTES = 8 * 1024;
const MAX_CACHED_FILE_IDS = 512;
const BASE64_TYPE_RE = /"type"\s*:\s*"base64"/u;

export interface PersistedFilesApiState {
	version: 1;
	entries: Record<string, string>;
}

interface SessionEntryLike {
	type?: string;
	customType?: string;
	data?: unknown;
}

export function readFilesApiState(
	branch: readonly unknown[],
): PersistedFilesApiState | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i] as SessionEntryLike | undefined;
		if (
			entry?.type !== "custom" ||
			entry.customType !== FILES_API_ENTRY_TYPE ||
			!isObject(entry.data) ||
			entry.data.version !== 1 ||
			!isObject(entry.data.entries)
		) {
			continue;
		}
		const entries: Record<string, string> = {};
		for (const [hash, fileId] of Object.entries(entry.data.entries)) {
			if (typeof fileId === "string" && fileId.length > 0) {
				entries[hash] = fileId;
			}
		}
		return { version: 1, entries };
	}
	return undefined;
}

type FetchFunction = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>;

export function resolveFilesApiImagesEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return !isDisabledFlag(env.PI_BLACK_FILES_API_IMAGES);
}

function extensionForMediaType(mediaType: string): string {
	switch (mediaType.toLowerCase()) {
		case "image/png":
			return "png";
		case "image/jpeg":
		case "image/jpg":
			return "jpg";
		case "image/webp":
			return "webp";
		case "image/gif":
			return "gif";
		default:
			return "bin";
	}
}

function resolveFilesEndpoint(requestUrl: string): string {
	try {
		const parsed = new URL(requestUrl);
		return `${parsed.origin}/v1/files`;
	} catch {
		return "https://api.anthropic.com/v1/files";
	}
}

function buildUploadHeaders(sourceHeaders: Headers): Headers {
	const out = new Headers();
	for (const [k, v] of sourceHeaders.entries()) {
		const lower = k.toLowerCase();
		if (
			lower === "content-type" ||
			lower === "content-length" ||
			lower === "x-client-request-id" ||
			lower === "x-stainless-retry-count"
		) {
			continue;
		}
		out.set(k, v);
	}
	ensureHeaderBeta(out, FILES_API_BETA);
	return out;
}

function resolveScopeBucket(headers: Headers, scopeKey?: string): string {
	if (scopeKey) return scopeKey;
	const rawAuth =
		headers.get("authorization") ?? headers.get("x-api-key") ?? "";
	const effectiveScope = rawAuth.includes("sk-ant-oat")
		? (headers.get("x-claude-code-session-id") ??
			headers.get("x-session-id") ??
			rawAuth)
		: rawAuth;
	const digest = createHash("sha256")
		.update(effectiveScope)
		.digest("hex")
		.slice(0, 16);
	return `scope:${digest}`;
}

export interface OffloadImagesResult {
	body: string;
	offloadedCount: number;
	bytesSaved: number;
	offloadedFileIds: string[];
}

/**
 * Per-session SHA-256 -> `file_id` cache for offloading base64 image blocks in
 * Anthropic `/v1/messages` payloads to the Files API (`files-api-2025-04-14`).
 * Content hashes exclude `sessionId` so `/fork` sessions inherit parent
 * `file_id`s directly for Turn-1 prompt-cache parity.
 * Graceful fallback: any upload error leaves the inline base64 intact.
 */
export class FilesApiImageOffloader {
	private readonly fileIdByScope = new Map<string, Map<string, string>>();
	private readonly dirtySessions = new Set<string>();
	private readonly minBytes: number;
	private totalCached = 0;

	constructor(minBytes = DEFAULT_MIN_OFFLOAD_BYTES) {
		this.minBytes = minBytes;
	}

	private evictOldestIfNeeded(): void {
		while (this.totalCached >= MAX_CACHED_FILE_IDS) {
			const firstEntry = this.fileIdByScope.entries().next().value;
			if (!firstEntry) {
				this.totalCached = 0;
				return;
			}
			const [scope, map] = firstEntry;
			const oldestHash = map.keys().next().value;
			if (oldestHash !== undefined) {
				map.delete(oldestHash);
				this.totalCached = Math.max(0, this.totalCached - 1);
			}
			if (map.size === 0) {
				this.fileIdByScope.delete(scope);
			}
		}
	}

	private recordMapping(
		scope: string,
		hash: string,
		fileId: string,
		sessionId?: string,
		markDirty = true,
	): void {
		let map = this.fileIdByScope.get(scope);
		if (!map) {
			map = new Map();
			this.fileIdByScope.set(scope, map);
		}
		if (!map.has(hash)) {
			this.evictOldestIfNeeded();
			this.totalCached++;
		}
		map.set(hash, fileId);
		if (sessionId && markDirty) {
			this.dirtySessions.add(sessionId);
		}
	}

	restoreState(
		sessionId: string | undefined,
		state: PersistedFilesApiState | undefined,
	): void {
		if (!sessionId || !state) return;
		this.reset(sessionId);
		for (const [hash, fileId] of Object.entries(state.entries)) {
			this.recordMapping(sessionId, hash, fileId, sessionId, false);
		}
		this.dirtySessions.delete(sessionId);
	}

	consumeDirtyState(
		sessionId: string | undefined,
	): PersistedFilesApiState | undefined {
		if (!sessionId || !this.dirtySessions.has(sessionId)) return undefined;
		this.dirtySessions.delete(sessionId);
		const map = this.fileIdByScope.get(sessionId);
		if (!map || map.size === 0) return { version: 1, entries: {} };
		return { version: 1, entries: Object.fromEntries(map.entries()) };
	}

	evictFileIdsMatching(errorText: string, sessionId?: string): number {
		if (!errorText) return 0;
		let evicted = 0;
		for (const [scope, map] of [...this.fileIdByScope.entries()]) {
			for (const [hash, fileId] of [...map.entries()]) {
				if (errorText.includes(fileId)) {
					map.delete(hash);
					this.totalCached = Math.max(0, this.totalCached - 1);
					if (!scope.startsWith("scope:")) this.dirtySessions.add(scope);
					if (sessionId) this.dirtySessions.add(sessionId);
					evicted++;
				}
			}
			if (map.size === 0) this.fileIdByScope.delete(scope);
		}
		return evicted;
	}

	evictFileIds(fileIds: readonly string[], sessionId?: string): number {
		if (fileIds.length === 0) return 0;
		const idSet = new Set(fileIds);
		let evicted = 0;
		const scopes = sessionId
			? ([
					[sessionId, this.fileIdByScope.get(sessionId)],
				] as Array<[string, Map<string, string> | undefined]>)
			: [...this.fileIdByScope.entries()];
		for (const [scope, map] of scopes) {
			if (!map) continue;
			for (const [hash, fileId] of [...map.entries()]) {
				if (idSet.has(fileId)) {
					map.delete(hash);
					this.totalCached = Math.max(0, this.totalCached - 1);
					if (!scope.startsWith("scope:")) this.dirtySessions.add(scope);
					if (sessionId) this.dirtySessions.add(sessionId);
					evicted++;
				}
			}
			if (map.size === 0) this.fileIdByScope.delete(scope);
		}
		return evicted;
	}

	reset(sessionId?: string): void {
		if (!sessionId) {
			this.fileIdByScope.clear();
			this.dirtySessions.clear();
			this.totalCached = 0;
			return;
		}
		const map = this.fileIdByScope.get(sessionId);
		if (map) {
			this.totalCached = Math.max(0, this.totalCached - map.size);
			this.fileIdByScope.delete(sessionId);
		}
		this.dirtySessions.delete(sessionId);
	}

	async offloadPayloadImages(
		rawBody: string,
		requestUrl: string,
		headers: Headers,
		fetchImpl: FetchFunction,
		scopeKey?: string,
		signal?: AbortSignal,
	): Promise<OffloadImagesResult> {
		if (!BASE64_TYPE_RE.test(rawBody)) {
			return {
				body: rawBody,
				offloadedCount: 0,
				bytesSaved: 0,
				offloadedFileIds: [],
			};
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(rawBody);
		} catch {
			return {
				body: rawBody,
				offloadedCount: 0,
				bytesSaved: 0,
				offloadedFileIds: [],
			};
		}
		if (!isObject(parsed) || !Array.isArray(parsed.messages)) {
			return {
				body: rawBody,
				offloadedCount: 0,
				bytesSaved: 0,
				offloadedFileIds: [],
			};
		}

		const targets: Array<{
			block: JsonObject;
			mediaType: string;
			data: string;
			rawBytes: number;
			hash: string;
		}> = [];

		const scope = resolveScopeBucket(headers, scopeKey);

		const visitContent = (content: unknown) => {
			if (!Array.isArray(content)) return;
			for (const block of content) {
				if (!isObject(block)) continue;
				if (
					block.type === "image" &&
					isObject(block.source) &&
					block.source.type === "base64" &&
					typeof block.source.data === "string" &&
					typeof block.source.media_type === "string"
				) {
					const data = block.source.data;
					const rawBytes = Math.floor((data.length * 3) / 4);
					if (rawBytes >= this.minBytes) {
						const hash = createHash("sha256")
							.update(block.source.media_type)
							.update("\0")
							.update(data)
							.digest("hex");
						targets.push({
							block,
							mediaType: block.source.media_type,
							data,
							rawBytes,
							hash,
						});
					}
				} else if (block.type === "tool_result" && Array.isArray(block.content)) {
					visitContent(block.content);
				}
			}
		};

		for (const msg of parsed.messages) {
			if (isObject(msg)) visitContent(msg.content);
		}

		if (targets.length === 0) {
			return {
				body: rawBody,
				offloadedCount: 0,
				bytesSaved: 0,
				offloadedFileIds: [],
			};
		}

		const filesUrl = resolveFilesEndpoint(requestUrl);
		const uploadHeaders = buildUploadHeaders(headers);
		let offloadedCount = 0;
		let bytesSaved = 0;
		const offloadedFileIds: string[] = [];

		for (const target of targets) {
			if (signal?.aborted) break;
			let fileId = this.fileIdByScope.get(scope)?.get(target.hash);
			if (!fileId) {
				try {
					const bytes = Buffer.from(target.data, "base64");
					const ext = extensionForMediaType(target.mediaType);
					const form = new FormData();
					form.append(
						"file",
						new Blob([bytes], { type: target.mediaType }),
						`img-${target.hash.slice(0, 12)}.${ext}`,
					);
					const res = await fetchImpl(filesUrl, {
						method: "POST",
						headers: uploadHeaders,
						body: form,
						...(signal ? { signal } : {}),
					});
					if (res.ok) {
						const json = (await res.json()) as { id?: unknown };
						if (typeof json.id === "string" && json.id.length > 0) {
							fileId = json.id;
							this.recordMapping(scope, target.hash, fileId, scopeKey);
						}
					} else {
						void res.body?.cancel().catch(() => {});
					}
				} catch {
					// Graceful fallback: keep inline base64.
				}
			}

			if (fileId) {
				target.block.source = { type: "file", file_id: fileId };
				offloadedCount++;
				bytesSaved += target.data.length;
				offloadedFileIds.push(fileId);
			}
		}

		if (offloadedCount === 0) {
			return {
				body: rawBody,
				offloadedCount: 0,
				bytesSaved: 0,
				offloadedFileIds: [],
			};
		}

		ensureHeaderBeta(headers, FILES_API_BETA);

		return {
			body: JSON.stringify(parsed),
			offloadedCount,
			bytesSaved,
			offloadedFileIds,
		};
	}

	clear(): void {
		this.reset();
	}
}
