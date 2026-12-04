# Pi Black

Use your Claude Max (or Pro) subscription with Pi.

This release updates the Pi package for Pi 1.8.0+ (while keeping the standalone build on Pi 1.6.0) and aligns the Claude Code protocol to 2.1.336 in both the Pi package and standalone binaries. OAuth requests disable Pi's message threads, use the interactive `cli` entrypoint (avoiding the ~1.8×–2.9× `sdk-cli` 5-hour window multiplier in `anthropics/claude-code#97074`), compute `cch` with the native byte-level hash view and in-place patching, and align adaptive thinking (`display: "summarized"` by default; `"omitted"` configurable), `context_management` (`clear_thinking_20251015`, plus optional `compact_20260112`), and Claude Code 2.1.336 betas/tool names.

The Pi package also adds configurable `5m`/`auto`/`1h` cache TTL (`extended-cache-ttl-2025-04-11`), Files API image offloading (`files-api-2025-04-14`), 4-breakpoint quantized conversation anchoring, deterministic tool & JSON-schema canonicalization, static/dynamic system splitting, `PrefixStabilizer` volatility quarantine, thinking-block signature binding, Pi `CacheWarmer` coordination + warm-ping pinning, warm-resume-safe cold-cache (and opt-in warm-breakeven) microcompaction (with codemode `nestedCalls`, image dedup, and cold image eviction), duplicate & subset `read` short-circuiting, ingestion-time ANSI/spinner hygiene + runaway output spill, SSE idle watchdog, retry-count parity, built-in Anthropic prefix-cache compaction (with owner-only hardened disk captures), and `/pi-black` telemetry (`settings`, `audit`, `stats`, `ttl`, `microcompact`).

This unofficial release is installable as a Pi package from its Git tag. It also applies the repository's retained patch series to the immutable Pi commit recorded in `config/pi.env` and builds Pi's six supported standalone targets.

Install the package with:

```sh
pi install git:github.com/caioniehues/pi-black@<tag>
```

On macOS or Linux, install the standalone build and its interactive update detector with:

```sh
curl -fsSL https://github.com/caioniehues/pi-black/releases/latest/download/install.sh | sh
```

Binary assets include:

- macOS arm64 and x64 archives;
- Linux arm64 and x64 archives;
- Windows arm64 and x64 archives;
- the macOS/Linux installer and auto-update launcher;
- the exact `git am` patch series;
- pinned source/build metadata;
- SHA-256 checksums and generated provenance.

This project is unofficial and is not affiliated with or endorsed by Anthropic or the upstream Pi project. It contains no OAuth credentials, account identifiers, device identifiers, captures, or private system prompts. Users must provide their own credentials and are responsible for complying with applicable service terms.
