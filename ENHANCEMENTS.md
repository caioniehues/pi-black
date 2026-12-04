# pi-black Enhancement Roadmap & Empirical Analysis

> Grounded in 45 live session captures from `/home/caio/.pi/agent/cache/pi-black` (2,059 requests, `98.2%–98.5%` cache hit, `0` `ttl-expired` misses, max `761` messages) and Pi 1.6.0's extension API.

## 1. Empirical Baseline (What Actually Costs Tokens & Latency)

| Component | Share / Volume (45 live sessions) | Key Observation |
| :--- | :--- | :--- |
| `tool_result` (total) | **9.53 MB** (`79%` of payload) | Dominates context growth and wire size |
| ↳ Images (`image/png` × 70, `jpeg` × 1) | **6.92 MB** (`72.6%` of `tool_result`, ~**60,840** vision tokens) | `codemode`: 41 imgs (`3.58 MB`), `Read`: 30 imgs (`3.33 MB`); 6 byte-identical duplicates |
| ↳ `Bash` text | `1.66 MB` across 1,024 calls | Avg `1.6 KB`/call; many small iterative loops |
| ↳ `Read` text | `445 KB` across 96 calls | **8 exact duplicate reads (`677 KB` incl. images)** + 22 multi-reads of same file |
| ↳ `codemode` text | `321 KB` across 57 calls | 19 of 25 spilled output files were `codemode` |
| `assistantToolUse` | `0.96 MB` | `Bash` (`553 KB`), `Edit`/`Write` (`186 KB`), `codemode` (`34 KB`) |
| `system` | `0.92 MB` | ~`20 KB`/session |
| `tools[]` schema | `0.38 MB` | Avg `9` tools (max `12`), ~`8.4 KB`/session |
| `userText` / `assistantText` / `thinking` | `0.05` / `0.11` / `0.10 MB` | Small in history; output/thinking still dominates **5h quota burn** |

### Ruled Out (Low ROI / Blocked by API)
- **Zero-invalidation warm `cache_edits` (`tool_result.cache_reference`)**: Empirically rejected on Pro/Max OAuth (`HTTP 400 invalid_request_error: Extra inputs are not permitted`).
- **Image >`1568px` downscaling**: `0` of `71` live images exceeded `1568px` (dominant size `1160×720`).
- **JSON pretty-print / whitespace minification**: Only `1.8 KB` / `104 B` across 45 sessions — negligible.
- **Tool Search / `defer_loading`**: Avg `9` tools (`8.4 KB`/session) — too small to justify extra round-trips.

---

## 2. Angle 1 — The Hidden Image Tax (#1 Bottleneck)

Because Pi's `CacheWarmer` keeps the cache warm indefinitely (`0` TTL misses), `coldImageEviction` in `src/microcompact.ts` **never fires**. Old screenshots remain in context for hundreds of turns, consuming ~`1,100` vision tokens/turn and re-uploading megabytes of base64 JSON every turn.

1. **Ingestion-time image deduplication (0% cache invalidation)**
   - SHA-256 hash every incoming image in `tool_result`.
   - If the exact image is already present in the session (occurred 6× in 45 sessions), replace it before it enters history with a compact text pointer (`[identical image to turn N, sha256:...]`).
2. **Include images in `warmMicrocompact` (break-even sweep)**
   - Currently `warmMicrocompact` only counts text `tool_result`s >= `2,000` chars.
   - Counting old images (~`1,100` tokens each + MBs of wire bytes) lets a single break-even sweep reclaim tens of thousands of tokens and slash upload latency.
3. **Files API (`files-api-2025-04-14`) for image references** *(pending live OAuth probe)*
   - Upload each screenshot once via `POST /v1/files` and reference `{ type: "image", source: { type: "file", file_id } }`.
   - Same vision token count, but eliminates re-uploading 3–5 MB of base64 JSON on every turn (faster upload + lower TTFT + tiny capture files).
4. **Optional PNG → WebP/JPEG transcoding at ingestion**
   - If Files API is unavailable on OAuth, lossy-high-quality WebP/JPEG at ingestion cuts wire payload bytes by 5–10× with zero cache invalidation (note: vision token count depends on pixel dimensions, not byte size).

---

## 3. Angle 2 — Pro/Max Subscription Quota Arbitrage

On Claude Pro/Max, **output tokens (including `thinking`) burn the 5-hour window ~5× faster than uncached input and ~50× faster than cached reads**.

1. **Turn-aware dynamic `effort` (0% cache invalidation)**
   - Verified in Pi 1.6.0: `output_config.effort` sits *after* message `cache_control`, so changing it per turn never busts the prompt cache.
   - Currently `src/cache-optimizer.ts` only lowers `effort` when 5h utilization >= `80%` (`DEFAULT_EFFORT_GOVERNOR_THRESHOLD = 0.8`, configurable via `PI_BLACK_EFFORT_GOVERNOR_THRESHOLD`).
   - Automatically stepping `effort` down on mechanical turns (short confirmations, tool-retry loops, simple bash follow-ups) while keeping `high`/`max` for complex user prompts saves substantial 5h quota with zero cache penalty.
2. **Idle-cap on `CacheWarmer` pings**
   - Currently `extensions/pi-black.ts` only suppresses warming pings when 5h quota >= `85%` or TTL > `10m`.
   - On a 150k-token session, unattended warming pings every ~4.5m while AFK silently burn `0.1×` cache reads repeatedly.
   - Track user activity via Pi's `ui_prompt_start` / `turn_start` hooks and cap consecutive unattended warm pings (e.g., max 2–3 pings / ~15m idle).
3. **Cadence-aware `auto` TTL**
   - Factor actual observed inter-turn gap into `cacheTtl: "auto"` instead of using token count alone: stay on `5m` (`1.25×` write) during rapid-fire `<2m` coding loops; upgrade to `1h` (`2.0×` write) only when prefix is large *and* idle gaps regularly approach `4m+`.

---

## 4. Angle 3 — Tree/Fork & Cross-Session Cache Sharing

Anthropic's prompt cache is **account-scoped**, not session-scoped. Any `/tree` jump, `/fork`, or subagent sharing an identical prefix hits the warm cache on Turn 1.

1. **Persist `PrefixStabilizer` state in the session branch**
   - Currently `extensions/pi-black.ts` calls `stabilizer.reset()` on `session_tree` and does not restore on `session_before_fork`.
   - Persisting the `<system-update>` injection map via `pi.appendEntry(...)` (same pattern as `pi-black:microcompact`) ensures `/tree` and `/fork` inherit the exact ancestor prefix and get a **Turn-1 warm cache hit**.
2. **Fix the `677 KB` duplicate-read leak in `dedupReads`**
   - Handle image-returning `Read` calls.
   - Use **per-file dirty tracking** so editing `fileB` does not invalidate cached read state for `fileA`.
   - Support **subset line-range deduplication** (reading lines `10–40` when `1–200` of the unmodified file is already in context) and repeated identical read-only `grep`/`find`/`ls` calls when no write occurred in between.

---

## 5. Angle 4 — Smarter Compaction (Math + Model Quality)

At **761 messages**, compaction is as much about preventing context rot ("lost in the middle") as saving tokens.

1. **Value-scored eviction instead of strict FIFO**
   - Currently `microcompactMessages` clears strictly oldest-first for tool outputs >= `2,000` chars.
   - Score candidates to evict **superseded file reads, failed `Bash`/`codemode` retries, and old screenshots first**, while preserving architecture docs, key diffs, and final successful outputs longer.
2. **Dynamic break-even math for `warmMicrocompact`**
   - Replace the static `40,000` token threshold with exact break-even math:
     `reclaimableTokens × expectedRemainingTurns > suffixTokensFromEarliestEdit × writeMultiplier`.
3. **Server-side compaction (`compact_20260112`)** *(pending live OAuth probe)*
   - Official Context Editing API (`anthropic-beta: compact-2026-01-12`, min trigger `50,000` input tokens).
   - Summarizes in-place on Anthropic's servers and returns a `compaction` block.

---

## 6. Visibility & Housekeeping

1. **Per-tool & cache-tier breakdown in `/pi-black stats`**: Show which tools own what % of the active context window + 5m write vs 1h write vs cache read cost split.
2. **Auto-prune old capture JSONs**: Cap `/home/caio/.pi/agent/cache/pi-black/*.json` by max age / max count (currently 45 files, `13.58 MB`, up to `4.56 MB` each).

---

## 7. Live OAuth Beta Probe Results

Empirically tested on `claude-sonnet-4-6` against live Pro/Max OAuth (`api.anthropic.com/v1/messages?beta=true` & `/v1/files`):

| Beta / Feature | Result | Details |
| :--- | :--- | :--- |
| **`compact-2026-01-12`** (`compact_20260112`) | **HTTP 200 (Supported)** | Returned `context_management: { applied_edits: [] }` and `usage.iterations`. Server-side in-place compaction works on Pro/Max OAuth. |
| **`files-api-2025-04-14`** (`/v1/files`) | **HTTP 200 + Cache Parity PASS** | `POST /v1/files`, `/v1/messages` with `image.source.type = "file"`, and `DELETE /v1/files/{id}` all succeeded. 2-turn cache-parity probe proved **100% prompt-cache hit**: Turn 1 `cache_creation_input_tokens = 4,212` → Turn 2 `cache_read_input_tokens = 4,212`, `cache_creation_input_tokens = 0`. |
| **`context-management-2025-06-27`** (`clear_thinking_20251015` + `clear_tool_uses_20250919`) | **Schema Accepted** | Passed schema validation (`thinking_turns` accepted); returned expected `HTTP 400` only because the minimal probe omitted `thinking: { type: "adaptive" }` — validating our guard in `src/claude-code-protocol.ts`. |

> **Implication:** Both **Files API image offloading** (100% prompt-cache parity verified, solving the 6.92 MB / 72.6% base64 image upload bloat) and **server-side compaction (`compact_20260112`)** are empirically proven on Pro/Max OAuth.

## 8. Implementation Status (Verified with `npm run check` — 15/15 files, 146/146 tests)

- **Part A (Implemented):**
  - Ingestion-time byte-identical image deduplication across all tools (`dedupImages`, default `true`) in `src/microcompact.ts`.
  - Accurate PNG IHDR vision token estimation (`estimateImageTokens`) in `src/microcompact.ts`.
  - Files API image offloading (`filesApiImages`, default `true`, `>=8 KB`, SHA-256 cached `file_id`, persisted per session via `pi-black:files-api` with 400/404 auto-eviction and graceful fallback) in `src/files-api.ts` + `src/claude-code-protocol.ts`.
- **Part B (Implemented):**
  - Server-side compaction mode `contextManagement: "compact"` (`compact_20260112` + `compact-2026-01-12` beta + `serverCompactTrigger`, default `150_000`, min `50_000`) in `src/claude-code-protocol.ts`.
  - `ServerCompactionStore` SSE observer, branch persistence (`pi-black:server-compaction`), and ordered Turn N+1 replay so streamed `compaction` blocks survive `@earendil-works/pi-ai` and reloads.
- **Part C (Implemented):**
  - `PrefixStabilizer` state persistence across `/tree`, `/fork`, and `/reload` (`pi-black:prefix-stabilizer` branch entry) in `src/prefix-stabilizer.ts` + `extensions/pi-black.ts`.
  - `CacheWarmer` idle ping cap (`maxIdleWarmPings`, default `3`) reset on `turn_start`/`agent_start` in `extensions/pi-black.ts`.
  - Subset line-range read deduplication with byte-exact substring verification and per-file dirty tracking in `src/microcompact.ts`.
- **Part D (Implemented):**
  - Position-aware break-even math (`evaluateWarmBreakeven`) + suffix-first & value-scored eviction (`preserveUnmodifiedReads`) in `src/microcompact.ts`.
  - Opt-in turn-aware dynamic trailing effort (`dynamicEffort` / `PI_BLACK_DYNAMIC_EFFORT`, default `false`) in `src/cache-optimizer.ts`.
  - Cadence-aware `auto` TTL (stays on `5m` during `<3m` rapid loops, sticky promotion to `1h` on `3m+` gaps or ratchet) in `src/telemetry.ts` + `src/cache-optimizer.ts`.
  - Per-session drift/compaction forensics isolation in `src/telemetry.ts` and cache-tier breakdown (`read` / `5m-write` / `1h-write` / `input`) in `/pi-black stats` (`src/stats-ledger.ts`).
