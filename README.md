# Pi Black

Use your Claude Max (or Pro) subscription with Pi — with Claude Code 2.1.336-compatible requests and automatic prompt-cache, token, and subscription-limit optimizations.

Pi Black is an unofficial Pi package that routes Anthropic OAuth requests through your Claude subscription usage by reproducing Claude Code 2.1.336 request conventions, while maximizing cache hits and stretching 5-hour / 7-day quota limits. The retained source patch series (`patches/0001`–`0008`) and standalone-binary build system remain available as a fallback.

This is a fork of [`paoloanzn/pi-black`](https://github.com/paoloanzn/pi-black). Every install command below uses this fork.

## Install

Pi Black has three independently versioned compatibility surfaces:

| Component | Compatible version |
| --- | --- |
| Pi package | Pi 1.8.0 or newer (CI-tested on 1.8.0) |
| Standalone `pi-black` binary | Based on Pi 1.6.0 |
| Claude Code protocol | 2.1.336 |

The Pi package requires Pi 1.8.0 or newer, with no upper version limit. Future Pi releases are trusted until an incompatibility is identified; the package peer dependencies are `"*"` because Pi supplies its core packages at runtime.

```sh
pi install git:github.com/caioniehues/pi-black
```

Pi checks unpinned Git packages for updates in the background. When a newer Pi Black commit is available, Pi displays a package-update notice; apply it with:

```sh
pi update --extensions
```

For a reproducible install, pin a release tag:

```sh
pi install git:github.com/caioniehues/pi-black@<tag>
```

Then use Pi's normal Anthropic login:

```text
/login anthropic
```

The package replaces only the built-in Anthropic provider implementation and transforms only OAuth-token requests (skipping API-key requests, non-Anthropic providers, and callers passing a custom injected Anthropic SDK `client`). It preserves Pi's credential storage, OAuth refresh, model behavior, tools, retries, streaming, and usage accounting.

## Commands

| Command | Purpose |
| --- | --- |
| `/pi-black` | Show active `cc_version`, `entrypoint`, identity mode (never printing values), cache-hit %, effective subscription mileage (`X.X×`), miss forensics, savings counters, active features, and rate-limit headroom (`5h` / `7d`). |
| `/pi-black settings` | Open an interactive TUI menu to configure any Pi Black setting and save it to `~/.pi/agent/pi-black.json` immediately (no restart). Also supports `/pi-black settings show`, `/pi-black settings <key> <value>`, and `/pi-black settings reset [key]`. |
| `/pi-black audit` | Live per-section estimated token breakdown (`tools`, `system`, `tool_results`, `thinking`, `messages`), top 5 heaviest tool schemas, active cache breakpoints, and last major cache-miss cause. |
| `/pi-black stats` | Cross-session **Last 7d** and **All-time** cache-hit %, quota mileage multiplier, total tokens saved, and miss forensics from `~/.pi/agent/cache/pi-black/stats.json`. |
| `/pi-black ttl [auto\|5m\|1h]` | Set or cycle Anthropic prompt-cache TTL (`auto` → `1h` → `5m` → `auto`), persisted on the session branch. |
| `/pi-black microcompact` | Schedule immediate microcompaction of stale/superseded tool results on the next turn. |

## What it does

### Claude Code 2.1.336 wire compatibility (`src/claude-code-protocol.ts`)
- **System-block ordering & identity scrubbing**: Emits `system[0]` (`x-anthropic-billing-header`) and `system[1]` (`You are a Claude agent, built on Anthropic's Claude Agent SDK.` with `cache_control` when budget allows), and scrubs only the exact stock Pi/Shuvpi harness identity sentence in remaining system text without altering unrelated `pi` prose or paths.
- **Prompt-dependent `cc_version` & native `cch`**: Derives the 3-hex `cc_version` suffix from the first non-whitespace user prompt in `payload.messages` (falling back to `context.messages`), uses the interactive `cli` entrypoint by default (avoiding the ~1.8×–2.9× `sdk-cli` 5-hour window multiplier in `anthropics/claude-code#97074`), and computes byte-level seeded XXH64 `cch` checksums in place (emptying string `model` values at any depth and excluding `max_tokens`/`fallbacks`/`fallback_credit_token` with native comma rules).
- **Native per-turn billing attribution (partial)**: Appends `cc_prompt_id` (fresh v4 uuid), `cc_turn_origin=human`, `cc_prompt_index`, and `cc_turn_index` after `cch` (covered by the `cch` hash). Indexes count human prompts, excluding tool-result continuations; native's exact internal counting is not reconstructable from a single request. Disable with `PI_BLACK_BILLING_ATTRIBUTION=0` to send only `cc_version`/`cc_entrypoint`/`cch`. Native first-party captures also contain `cc_workload`, `cc_is_subagent`, and `cc_prev_req`, which Pi Black does not reconstruct; native `system[1]` also omits `cache_control`, while the large system prompt uses `scope: "global"` (see `VALIDATION.md`).
- **Thread-less OAuth requests & full headers**: Disables Pi's `message-threads-2026-08-12` on OAuth so every turn retains `system[0]` + `cch`, sends `user-agent`, `x-app: cli`, `x-claude-code-session-id` (with case-insensitive `x-session-id` fallback for warm-up calls), per-request `x-client-request-id`, and incrementing `x-stainless-retry-count` on retries.
- **Adaptive thinking, betas & tool names**: Defaults adaptive thinking to `display: "summarized"` (configurable to `"omitted"` or `"preserve"`) and `context_management` to Claude Code's `clear_thinking_20251015` (`keep: "all"`), supports Anthropic server-side compaction (`contextManagement: "compact"` via `compact_20260112` + `compact-2026-01-12` beta), attaches matching Claude Code betas (`context-management-2025-06-27`, `extended-cache-ttl-2025-04-11` when using `1h`/`auto`, `thinking-token-count-2026-05-13`, `effort-2025-11-24`), and maps Claude Code 2.1.336 tool names on the wire (including `Agent`, `ListAgents`, `ScheduleWakeup`, `ReportFindings`, `ToolSearch`, `Workflow`).
- **Live `~/.claude.json` discovery**: Lazily re-checks file metadata so signing into Claude Code after starting Pi is picked up without a restart; never copies, prints, or persists credentials or IDs.
- **Zombie-stream SSE watchdog**: Aborts silently stalled Anthropic SSE responses after 90s (`PI_BLACK_STREAM_IDLE_TIMEOUT_MS`) — well before a 5-minute prompt cache expires (versus Pi's 300s default HTTP idle timeout).

### Prompt-cache & prefix-stability engine (`src/cache-optimizer.ts`, `src/prefix-stabilizer.ts`, `src/thinking-binding.ts`, `src/files-api.ts`)
- **Configurable cache TTL (`5m` default, optional `auto` / `1h`)**: Defaults to `5m` (`1.25×` writes, matching Claude Code); switch to `auto` or `1h` via `/pi-black ttl` or `/pi-black settings`. In `auto` mode, pins `tools` + `system` at `1h` (`extended-cache-ttl-2025-04-11`), keeps `messages` at `5m` while small or in rapid `<3m` loops, and auto-promotes `messages` to `1h` once prompt size crosses `25,000` tokens with `3m+` gaps **or** immediately after a single `ttl-expired` cache miss (tiny headless/subagent runs `< 10k` tokens stay on `5m`). Enforces Anthropic's monotonic TTL rule (`1h` never follows `5m`) and respects `cacheRetention: "none"`.
- **Files API image offloading (`src/files-api.ts`)**: Uploads base64 images `≥ 8 KB` once to `/v1/files` (`files-api-2025-04-14`) and rewrites payloads to `{ type: "file", file_id }`, persisted per session branch (and inherited across `/fork` for Turn-1 cache hits) with automatic 400/404 eviction and inline fallback.
- **4-breakpoint quantized anchoring**: Adds a pinned conversation-history anchor every 8 messages alongside Pi's trailing breakpoint (strictly capped at Anthropic's 4-breakpoint limit by `enforceCacheControlBudget`) so tail retries, edits, or large tool bursts still hit cache.
- **Deterministic tool canonicalization**: Alphabetically sorts active tools (keeping `defer_loading: true` placeholders at the end and `cache_control` on the last active tool) and recursively sorts JSON-schema object keys (preserving array order) so `/reload` and MCP restarts emit byte-identical tool JSON.
- **Static vs. dynamic system-prompt splitting**: Losslessly and idempotently splits Pi's static harness instructions from `<project_context>`/`<skills>`/`<cwd>` so editing `AGENTS.md` or switching worktrees still hits cache on tools + static instructions.
- **System-prompt volatility quarantine (`PrefixStabilizer`)**: Pins Turn 1's `system` prefix per session (persisted across `/reload`, `/tree`, and `/fork`) and redirects modest mid-session `system` mutations (`≤ 40%` line diff, e.g. dynamic timestamps or git status from third-party extensions) into a trailing `<system-update>` block in `messages`, preventing full cache wipes and thinking-signature invalidation. Intentional full replacements (`> 40%` diff), compactions, and tree switches reset or restore the pin.
- **Thinking-block signature binding**: Fingerprints `system` (masking dynamic `cch`) + `tools`, strips invalidated `thinking`/`redacted_thinking` blocks on prefix changes or Anthropic `prefix_binding_mismatch` diagnostics, and never mutates on-disk session files.
- **Pi `CacheWarmer` coordination & warm-ping pinning**: Hooks `cache_warming_decision` to suppress redundant 5m pings when our `1h` cache already has `> 10` minutes remaining, when 5h utilization is `≥ 85%`, or after `3` consecutive unattended idle pings (`PI_BLACK_MAX_IDLE_WARM_PINGS`), and pins the exact prior TTL and trailing effort on `max_tokens: 1` warm pings so warm pings can never trigger cache writes.
- **Zero-cache-penalty quota & turn effort governor**: When `anthropic-ratelimit-unified-5h-utilization` reaches `≥ 80%` (or on mechanical/confirmation turns when opt-in `PI_BLACK_DYNAMIC_EFFORT=1` is enabled), steps trailing mid-conversation effort markers (`supportsMidConvoEffort`) from `high`/`xhigh`/`max` down to `medium` without touching the cached prefix.

### Token savings & compaction (`src/microcompact.ts`, `src/tool-hygiene.ts`, `src/prefix-cache.ts`)
- **Cold-cache & optional warm-breakeven microcompaction (warm-resume safe)**: Runs in `context` when the cache is genuinely cold (verified against a persisted `pi-black:warmth` session entry so `/reload` and quick `pi -c` resumes never break a warm cache), or on warm turns when opt-in `PI_BLACK_WARM_MICROCOMPACT=1` finds a net-positive sweep reclaiming `≥ 40,000` tokens. Clears superseded file reads first (`≥ 200` chars, including edits inside Pi codemode `nestedCalls`), bulky older `toolResult`s (`≥ 800` chars), and older tool-generated base64 images (keeping the 4 newest tool results and 2 newest images intact).
- **Byte-exact duplicate `read`, subset-range, & duplicate-image short-circuiting**: Hashes freshly-read files and tool images at ingestion time (`tool_result`); collapses byte-identical reads, verbatim subset line-range slices of unmodified files, and byte-identical screenshots into 1-line pointers (zero stale-data risk, zero cache invalidation).
- **Ingestion-time `tool_result` hygiene & spill-to-file (`src/tool-hygiene.ts`)**: Strips ANSI/VT escape codes (via Node's `stripVTControlCharacters`), collapses `\r` progress-bar/spinner overwrite frames and blank-line spam, and spills runaway non-`read` outputs (`> 24,000` chars) to `~/.pi/agent/cache/pi-black/outputs/` (`0700`/`0600`) with a head+tail preview pointing to the file. `read` outputs are never altered or truncated.
- **Built-in Anthropic prefix-cache compaction**: Enabled by default (`PI_BLACK_PREFIX_CACHE_COMPACTION=0` to disable, e.g. if using standalone `pi-prefix-cache-compaction`). Supports background pre-summarization at 70% context, post-compaction 1-token warm-up, and hardened owner-only capture persistence (`0700`/`0600`, metadata stripped) for `pi -c`.

### Live telemetry, forensics & ledger (`src/telemetry.ts`, `src/stats-ledger.ts`)
- **Live footer pill & drift alerts**: Displays `5h:<pct>% · cache:<hit>% (<warmth>)` in Pi's footer and warns on the exact turn prefix drift occurs with extra `cacheWrite` token cost.
- **Cache-miss root-cause forensics & Haiku cliff guard**: Classifies unexpected large cache writes (`> 4k` tokens) into `ttl-expired`, `prefix-drift`, `mcp-tools-changed`, `compaction`, or `server-evicted`; computes effective subscription mileage (`1×` input, `0.1×` read, `1.25×` 5m write, `2.0×` 1h write); and warns once at `85k` tokens before Haiku's 100k 5× pricing cliff.
- **Cross-session stats ledger**: Persists anonymous daily aggregate counters (90-day retention, zero prompts/tokens/IDs) to `~/.pi/agent/cache/pi-black/stats.json` for `/pi-black stats`.

## Configuration & environment overrides

All core features work out of the box with zero configuration (only `warmMicrocompact` and `dynamicEffort` are opt-in):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PI_BLACK_CLAUDE_CODE_VERSION` | `2.1.336` | Override advertised Claude Code semver (invalid values ignored). |
| `PI_BLACK_CLAUDE_CODE_ENTRYPOINT` | `cli` | Override `cc_entrypoint` (`CLAUDE_CODE_ENTRYPOINT` is intentionally not inherited). |
| `PI_BLACK_BILLING_ATTRIBUTION` | `1` | Append native per-turn billing attribution (`cc_prompt_id`/`cc_turn_origin`/`cc_prompt_index`/`cc_turn_index`) after `cch`; `0` sends only `cc_version`/`cc_entrypoint`/`cch`. |
| `PI_BLACK_CONTEXT_WINDOW_CAP` | `400000` | Caps 1M Anthropic models to 400k effective context (scaling Pi auto-compaction, context meter, and background pre-compaction proportionally; `0` = native 1M; `/reload` to apply). |
| `PI_BLACK_CACHE_TTL` | `5m` | Cache TTL mode: `5m`, `auto`, or `1h`. |
| `PI_BLACK_AUTO_TTL_THRESHOLD` | `25000` | Prompt token threshold where `auto` promotes `messages` from `5m` to `1h`. |
| `PI_BLACK_CONTEXT_MANAGEMENT` | `cc` | `cc` (`clear_thinking_20251015` `keep: "all"`), `aggressive` (adds `clear_tool_uses_20250919` at 100k tokens & keeps 2 thinking turns), `compact` (server-side `compact_20260112`), or `0`/`off`. |
| `PI_BLACK_SERVER_COMPACT_TRIGGER` | `150000` | Input token threshold for server-side `compact_20260112` when `PI_BLACK_CONTEXT_MANAGEMENT=compact` (min `50000`). |
| `PI_BLACK_THINKING_DISPLAY` | `summarized` | Adaptive thinking display: `summarized` (visible thinking summaries), `omitted` (Claude Code default, fastest TTFT), or `preserve`. |
| `PI_BLACK_EFFORT_GOVERNOR_THRESHOLD` | `0.8` | 5-hour utilization threshold (`0`–`1`) to step trailing mid-convo effort down to `medium` (`0`/`off` to disable). |
| `PI_BLACK_DYNAMIC_EFFORT` | `0` | Set to `1` to step trailing mid-convo effort down to `medium` on mechanical/confirmation turns (opt-in). |
| `PI_BLACK_MAX_IDLE_WARM_PINGS` | `3` | Max consecutive unattended `CacheWarmer` pings while idle (`0` = unlimited). |
| `PI_BLACK_PIN_SYSTEM_PREFIX` | `1` | Set to `0` to disable `PrefixStabilizer` system-prompt volatility quarantine. |
| `PI_BLACK_CANONICAL_TOOLS` | `1` | Set to `0` to disable alphabetical tool sorting and recursive schema-key canonicalization. |
| `PI_BLACK_SPLIT_SYSTEM` | `1` | Set to `0` to disable static vs. dynamic (`<project_context>`/`<skills>`/`<cwd>`) system splitting. |
| `PI_BLACK_ANCHOR_BREAKPOINT` | `1` | Set to `0` to disable quantized 8-message conversation anchor breakpoints. |
| `PI_BLACK_THINKING_BINDING` | `1` | Set to `0` to disable stale thinking-block stripping (e.g. if using standalone `pi-thinking-binding`). |
| `PI_BLACK_SCRUB_HARNESS_IDENTITY` | `1` | Set to `0` to keep Pi's stock harness identity sentence untouched. |
| `PI_BLACK_MICROCOMPACT` | `1` | Set to `0` to disable cold-cache microcompaction. |
| `PI_BLACK_WARM_MICROCOMPACT` | `0` | Set to `1` to allow net-positive breakeven microcompaction sweeps while cache is warm (opt-in). |
| `PI_BLACK_WARM_MIN_RECLAIM_TOKENS` | `40000` | Minimum reclaimable tokens required before a warm microcompaction sweep runs. |
| `PI_BLACK_DEDUP_READS` | `1` | Set to `0` to disable byte-exact and subset-range duplicate `read` short-circuiting. |
| `PI_BLACK_DEDUP_IMAGES` | `1` | Set to `0` to disable byte-identical image deduplication at ingestion. |
| `PI_BLACK_FILES_API_IMAGES` | `1` | Set to `0` to disable offloading base64 images (`≥ 8 KB`) to Anthropic's Files API (`files-api-2025-04-14`). |
| `PI_BLACK_EVICT_COLD_IMAGES` | `1` | Set to `0` to disable cold-cache eviction of older tool-generated images. |
| `PI_BLACK_TOOL_HYGIENE` | `1` | Set to `0` to disable ingestion-time ANSI/spinner cleanup on non-`read` tools. |
| `PI_BLACK_MAX_TOOL_RESULT_CHARS` | `24000` | Spill non-`read` outputs larger than this to `~/.pi/agent/cache/pi-black/outputs/` (`0` to disable). |
| `PI_BLACK_STREAM_IDLE_TIMEOUT_MS` | `90000` | Abort silently stalled SSE streams after this many ms (`0` to disable). |
| `PI_BLACK_FOOTER_STATUS` / `PI_BLACK_DRIFT_ALERTS` | `1` | Set to `0` to hide the live footer telemetry pill or prefix-drift warning toasts. |
| `PI_BLACK_PERSIST_STATS` / `PI_BLACK_STATS_PATH` | `1` | Set `PI_BLACK_PERSIST_STATS=0` to disable `~/.pi/agent/cache/pi-black/stats.json`. |
| `PI_BLACK_PREFIX_CACHE_COMPACTION` | `1` | Set to `0` to disable built-in Anthropic prefix-cache compaction (`BACKGROUND`, `BACKGROUND_AT`, `PERSIST`, `WARMUP` sub-flags available). |

## Architecture

| File | Responsibility |
| --- | --- |
| `extensions/pi-black.ts` | Pi extension entry point, hooks, live footer/alerts, and `/pi-black` command router |
| `src/anthropic-provider.ts` | Wraps Pi's built-in Anthropic provider for OAuth tokens only (skips API keys & injected `client`) and caps 1M models to 400k |
| `src/claude-code-protocol.ts` | `cc_version`, metadata discovery, CC 2.1.336 betas/thinking/tool mapping, `ServerCompactionStore` (via `onProviderStreamEvent`), retry-count parity, SSE watchdog |
| `src/cch.ts` | Pure-JS seeded XXH64 hasher and byte-level JSON scanner for native in-place `cch` checksum patching |
| `src/files-api.ts` | Per-session Anthropic Files API (`files-api-2025-04-14`) image offloading, `/fork`-safe persistence, and 400/404 eviction |
| `src/cache-optimizer.ts` | Configurable `5m`/`auto`/`1h` TTL, monotonic TTL guard, quantized anchoring, tool/schema canonicalization, static/dynamic system split, warm-ping pin, quota & dynamic effort governor |
| `src/prefix-stabilizer.ts` | Turn 1 system-prompt pinning, retry-safe `<system-update>` volatility quarantine, and branch persistence |
| `src/microcompact.ts` | Warm-resume-safe cold/warm-breakeven microcompaction, codemode `nestedCalls`, image eviction, duplicate `read`/image dedup |
| `src/tool-hygiene.ts` | Ingestion-time ANSI/spinner cleanup and owner-only runaway output disk spilling |
| `src/thinking-binding.ts` | Thinking-block signature fingerprinting (`cch`-masked) & stale-thinking stripping |
| `src/cache-ttl.ts` | Session-scoped `/pi-black ttl [auto\|5m\|1h]` state, baseline restore across `/new`/`/tree`, & status indicator |
| `src/prefix-cache.ts` | Built-in Anthropic prefix-cache compaction, background pre-summarization, warm-up & hardened disk capture |
| `src/telemetry.ts` | 4-breakpoint guard, prefix-drift detector, rate-limit header parser, lazy vision-aware token audit, miss forensics, Haiku cliff guard, warmth state |
| `src/stats-ledger.ts` | Atomic cross-session daily quota-mileage ledger (`/pi-black stats`) |
| `src/settings.ts` | Persistent `~/.pi/agent/pi-black.json` settings & interactive `/pi-black settings` TUI menu |
| `src/utils.ts` | Shared helpers (`atomicWriteFile`, `resolvePiAgentDir`, `ensurePayloadBeta`/`ensureHeaderBeta`, PNG IHDR `estimateImageTokens`) |

## Verification, wire probe & benchmark

```sh
npm ci --ignore-scripts
npm run check          # tsc --noEmit + vitest (15 test files, 146 tests — fake transports & local mocks only)
npm run probe:cc       # local-only wire-parity diff against your installed `claude` CLI (isolated temp dir, fake token)
npm run probe:pi       # real Pi 1.8 AgentSession + Pi Black against a loopback-only fake Anthropic server
npm run probe:pi -- --audit # additionally assert the fixes for audit regressions
npm run bench:cache    # offline 25-turn Stock Pi vs. Pi Black cache-hit & quota-mileage simulator
./scripts/verify.sh    # full CI check: shell/installer tests, secret scan, plugin tests, Pi 1.6.0 patches 0001-0008, Biome lint
```

Public CI uses fake transports only. It never makes provider requests and requires no credentials.

## Standalone installer and binaries

The Pi package is the recommended installation. macOS and Linux users who prefer the standalone patched build can install the latest native release as `pi-black`:

```sh
curl -fsSL https://github.com/caioniehues/pi-black/releases/latest/download/install.sh | sh
```

The installed launcher checks the latest release checksum at interactive startup. If the installed build differs, it offers to update before starting Pi Black. Downloads are checksum-verified; network-check failures are silent, while a rejected or failed update continues with the installed build. Set `PI_BLACK_NO_UPDATE_CHECK=1` to disable this check; Pi's `PI_OFFLINE=1` also disables it.

Install a specific standalone release with `PI_BLACK_RELEASE`:

```sh
curl -fsSL https://github.com/caioniehues/pi-black/releases/latest/download/install.sh | PI_BLACK_RELEASE=v1.6.0-cc2.1.332.3 sh
```

The repository pins an immutable commit from [`paoloanzn/pi`](https://github.com/paoloanzn/pi), applies the patch series under `patches/`, and delegates standalone compilation to Pi's release builder:

```sh
./scripts/verify.sh
./scripts/build-all.sh "$PWD/out"
```

Manual patch application:

```sh
git clone https://github.com/paoloanzn/pi.git pi
cd pi
git checkout --detach faac585884ae2c013a6b1400f3e9e77f10b34bac
git am ../pi-black/patches/*.patch
```

Build requirements and repeatability limits are in [`BUILD.md`](BUILD.md).

## Status and terms

This project is unofficial and is not affiliated with or endorsed by Anthropic or the upstream Pi project. Users must provide their own valid account credentials and determine whether use complies with applicable service terms. The compatibility mechanism is version-specific and must be revalidated when Claude Code or Pi changes.

No OAuth tokens, identifiers, captures, or private Claude state are included in the package or release artifacts. Pi and the derived patch are distributed under the MIT license; see [`LICENSE`](LICENSE).
