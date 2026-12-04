# Security

## Secrets

Do not commit or attach any of the following:

- Anthropic OAuth access or refresh tokens;
- `CLAUDE_CODE_DEVICE_ID` values;
- `CLAUDE_CODE_ACCOUNT_UUID` values;
- intercepted request captures;
- extracted private prompts or local Claude state.

The package reads matching identity values from Claude Code's local state in memory when available. It does not copy, log, or persist them. The retained patch can also read explicit runtime environment values. CI never reads local Claude state, performs a live provider request, or requires provider secrets.

## Local cache and telemetry files

Pi Black may write strictly local, owner-only (`0700`/`0600`), credential-free files under `~/.pi/agent/cache/pi-black/` (or `$PI_CODING_AGENT_DIR/cache/pi-black/`):

- `stats.json`: anonymous daily aggregate numeric counters (`requests`, token counts, cache-miss reason counts) for `/pi-black stats`. Contains no prompts, file paths, OAuth tokens, device IDs, or account UUIDs (disable with `PI_BLACK_PERSIST_STATS=0`).
- `outputs/*.log`: full text of runaway non-`read` tool outputs spilled when exceeding `PI_BLACK_MAX_TOOL_RESULT_CHARS` (pruned automatically after 7 days; disable with `PI_BLACK_MAX_TOOL_RESULT_CHARS=0`).
- `<session-id>.json` (written when built-in prefix-cache compaction and persistence are enabled — on by default): last Anthropic request capture with `metadata` and authentication keys stripped for `pi -c` prefix-cache compaction, saved atomically with `0700`/`0600` permissions (pruned after 14 days; disable persistence with `PI_BLACK_PREFIX_CACHE_PERSIST=0`, or disable the feature with `PI_BLACK_PREFIX_CACHE_COMPACTION=0`).

Rate-limit telemetry reads only Anthropic's non-sensitive `anthropic-ratelimit-*` and `retry-after` response headers and never inspects or retains authorization or cookie headers. Local drift probes (`npm run probe:cc`) run exclusively against an ephemeral `127.0.0.1` mock server inside a temporary isolated `CLAUDE_CONFIG_DIR` with synthetic tokens.

## Release verification

Every release contains `SHA256SUMS`. Verify an extracted download before use:

```sh
sha256sum -c SHA256SUMS
```

On macOS, use `shasum -a 256` if GNU `sha256sum` is unavailable. The standalone installer verifies its selected archive and launcher against this manifest. On later interactive starts, the launcher compares the installed archive digest with the latest release and verifies a downloaded installer before offering to apply it. Network or update failures do not block the installed binary.

The checksum manifest and assets are served by the same GitHub Release; checksums detect corruption but are not an independent signature. Release binaries are produced by Bun and are not Apple-notarized unless release notes explicitly state otherwise.

## Reporting

Use a private GitHub security advisory for vulnerabilities that could expose credentials or identifiers. Do not include live credentials or captures in reports.
