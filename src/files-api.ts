import { createHash } from "node:crypto";
import { isDisabledFlag, isObject, type JsonObject } from "./utils.ts";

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
	const existingBeta = out.get("anthropic-beta") ?? "";
	const betas = new Set(
		existingBeta
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
	);
	betas.add(FILES_API_BETA);
	out.set("anthropic-beta", [...betas].join(","));
	return out;
}

export interface OffloadImagesResult {
	body: string;
	offloadedCount: number;
	bytesSaved: number;
}

/**
 * In-memory SHA-256 -> `file_id` cache for offloading base64 image blocks in
 * Anthropic `/v1/messages` payloads to the Files API (`files-api-2025-04-14`).
 * Graceful fallback: any upload error leaves the inline base64 intact.
 */
export class FilesApiImageOffloader {
	private readonly fileIdByHash = new Map<string, string>();
	private readonly sessionHashes = new Map<string, Set<string>>();
	private readonly dirtySessions = new Set<string>();
	private readonly minBytes: number;

	constructor(minBytes = DEFAULT_MIN_OFFLOAD_BYTES) {
		this.minBytes = minBytes;
	}

	private recordMapping(
		hash: string,
		fileId: string,
		sessionId?: string,
		markDirty = true,
	): void {
		if (this.fileIdByHash.size >= MAX_CACHED_FILE_IDS) {
			const oldest = this.fileIdByHash.keys().next().value;
			if (oldest !== undefined) this.fileIdByHash.delete(oldest);
		}
		this.fileIdByHash.set(hash, fileId);
		if (sessionId) {
			let set = this.sessionHashes.get(sessionId);
			if (!set) {
				set = new Set();
				this.sessionHashes.set(sessionId, set);
			}
			set.add(hash);
			if (markDirty) this.dirtySessions.add(sessionId);
		}
	}

	restoreState(
		sessionId: string | undefined,
		state: PersistedFilesApiState | undefined,
	): void {
		if (!sessionId || !state) return;
		this.reset(sessionId);
		for (const [hash, fileId] of Object.entries(state.entries)) {
			this.recordMapping(hash, fileId, sessionId, false);
		}
		this.dirtySessions.delete(sessionId);
	}

	consumeDirtyState(
		sessionId: string | undefined,
	): PersistedFilesApiState | undefined {
		if (!sessionId || !this.dirtySessions.has(sessionId)) return undefined;
		this.dirtySessions.delete(sessionId);
		const hashes = this.sessionHashes.get(sessionId);
		if (!hashes || hashes.size === 0) return { version: 1, entries: {} };
		const entries: Record<string, string> = {};
		for (const hash of hashes) {
			const fileId = this.fileIdByHash.get(hash);
			if (fileId) entries[hash] = fileId;
		}
		return { version: 1, entries };
	}

	evictFileIdsMatching(errorText: string, sessionId?: string): number {
		if (!errorText) return 0;
		let evicted = 0;
		for (const [hash, fileId] of [...this.fileIdByHash.entries()]) {
			if (errorText.includes(fileId)) {
				this.fileIdByHash.delete(hash);
				for (const [sid, hashes] of this.sessionHashes.entries()) {
					if (hashes.delete(hash)) this.dirtySessions.add(sid);
				}
				if (sessionId) this.dirtySessions.add(sessionId);
				evicted++;
			}
		}
		return evicted;
	}

	reset(sessionId?: string): void {
		if (!sessionId) {
			this.fileIdByHash.clear();
			this.sessionHashes.clear();
			this.dirtySessions.clear();
			return;
		}
		const hashes = this.sessionHashes.get(sessionId);
		if (hashes) {
			for (const hash of hashes) this.fileIdByHash.delete(hash);
			this.sessionHashes.delete(sessionId);
		}
		this.dirtySessions.delete(sessionId);
	}

	async offloadPayloadImages(
		rawBody: string,
		requestUrl: string,
		headers: Headers,
		fetchImpl: FetchFunction,
		scopeKey?: string,
	): Promise<OffloadImagesResult> {
		if (!BASE64_TYPE_RE.test(rawBody)) {
			return { body: rawBody, offloadedCount: 0, bytesSaved: 0 };
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(rawBody);
		} catch {
			return { body: rawBody, offloadedCount: 0, bytesSaved: 0 };
		}
		if (!isObject(parsed) || !Array.isArray(parsed.messages)) {
			return { body: rawBody, offloadedCount: 0, bytesSaved: 0 };
		}

		const targets: Array<{
			block: JsonObject;
			mediaType: string;
			data: string;
			rawBytes: number;
			hash: string;
		}> = [];

		const rawAuth =
			headers.get("authorization") ?? headers.get("x-api-key") ?? "";
		const effectiveScope =
			scopeKey ||
			(rawAuth.includes("sk-ant-oat")
				? (headers.get("x-claude-code-session-id") ??
					headers.get("x-session-id") ??
					rawAuth)
				: rawAuth);
		const authScope = createHash("sha256")
			.update(effectiveScope)
			.digest("hex")
			.slice(0, 12);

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
							.update(authScope)
							.update("\0")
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
			return { body: rawBody, offloadedCount: 0, bytesSaved: 0 };
		}

		const filesUrl = resolveFilesEndpoint(requestUrl);
		const uploadHeaders = buildUploadHeaders(headers);
		let offloadedCount = 0;
		let bytesSaved = 0;

		for (const target of targets) {
			let fileId = this.fileIdByHash.get(target.hash);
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
					});
					if (res.ok) {
						const json = (await res.json()) as { id?: unknown };
						if (typeof json.id === "string" && json.id.length > 0) {
							fileId = json.id;
							this.recordMapping(target.hash, fileId, scopeKey);
						}
					}
				} catch {
					// Graceful fallback: keep inline base64.
				}
			}

			if (fileId) {
				target.block.source = { type: "file", file_id: fileId };
				offloadedCount++;
				bytesSaved += target.data.length;
			}
		}

		if (offloadedCount === 0) {
			return { body: rawBody, offloadedCount: 0, bytesSaved: 0 };
		}

		const existingBeta = headers.get("anthropic-beta") ?? "";
		const betas = new Set(
			existingBeta
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean),
		);
		betas.add(FILES_API_BETA);
		headers.set("anthropic-beta", [...betas].join(","));

		return {
			body: JSON.stringify(parsed),
			offloadedCount,
			bytesSaved,
		};
	}

	clear(): void {
		this.reset();
	}
}
