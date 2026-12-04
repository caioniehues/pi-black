# Pi Black repo audit

Scope: whole tree at commit `8a89c76` (working tree unchanged). Method: read every source file, ran the test suite, ran the local wire probe, and ran targeted local-only probes (127.0.0.1 mock and two live subscription requests) to check claims that unit tests cannot. No credentials, request headers, or bodies are recorded here.

## What was executed

| Check | Result |
| --- | --- |
| `npm run check` | 15 test files, 138 tests pass; `tsc --noEmit` clean |
| `npm run probe:cc` vs local `claude` 2.1.336 | fingerprint, version, `system[1]`, `x-app`, session header, `metadata.user_id`, betas PASS |
| Native 2.1.336 `cch` oracle (forced first-party header, 127.0.0.1 mock, real token) | native `2c2e7` == pi-black `2c2e7`; algorithm matches |
| Live OAuth, `5m` TTL | turn 1 `cacheWrite 1533` -> turn 2 `cacheRead 1533, cacheWrite 0`, HTTP 200 |
| Live OAuth, `1h` TTL | turn 1 `cacheWrite1h 2073` -> turn 2 `cacheRead 2073`, HTTP 200 |
| Live response headers | `anthropic-ratelimit-unified-*` present and parsed by telemetry |

Live requests were accepted by the API, but "billed to the subscription" is not observable from the client and stays unverified.

## Findings (ranked)

### Correctness and completeness

1. `incomplete:` 2.1.336 first-party billing header carries `cc_prompt_id`, `cc_turn_origin`, `cc_prompt_index`, `cc_turn_index` after `cch`; pi-black emits only `cc_version; cc_entrypoint; cch=…`. Emit them (turn/prompt indexes are derivable) or document the omission. Evidence: forced-first-party native capture; README claims full parity. `[src/claude-code-protocol.ts:310]`
2. `bug:` `patchClaudeCodeCch` throws `invalid cch billing value` on any already-patched 2.1.336 header, because the idempotency check requires `cch` at end-of-string. Executed against the native body. Replace with `/(?:^|;\s*)cch=[0-9a-f]{5}(?:;|$)/u`. `[src/cch.ts:387]`
3. `bug:` `resetSavedSettings` deletes `process.env` keys it did not set, so `/pi-black settings reset` silently drops a shell-exported `PI_BLACK_CACHE_TTL` / `PI_CACHE_RETENTION`. Executed: `{PI_BLACK_CACHE_TTL:"1h"}` -> `{}`. Track applied keys and restore them instead. `[src/settings.ts:472,478]`
4. `bug:` `/pi-black settings reset` (all) leaves the legacy `prefixCacheCompaction` section active and still reports it `[saved]`; "reset to defaults" is false. Executed. Clear that section too, or migrate it. `[src/settings.ts:481,387]`
5. `verify:` the committed cch oracles are 2.1.295 captures and the local probe runs in gateway mode, so CI can never observe native `cch`. Add a 2.1.336 oracle fixture and set `_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL=1` in the probe env to compare values directly. `[test/cch-native-oracle.test.ts:10, scripts/probe-claude-code.mjs:99, src/cch.ts:160]`
6. `caller:` extension hooks mutate every `anthropic-messages` request (API-key and injected-client included), contradicting README's "skips API keys & injected `client`". Gate them on the same OAuth check, or fix the README. `[src/thinking-binding.ts:286, src/microcompact.ts:1057, src/prefix-cache.ts:605 vs src/anthropic-provider.ts:118]`

### Smaller correctness

7. `bug:` duplicate-image collapses are recorded as duplicate reads, inflating `dedup_reads` in `/pi-black` and `/pi-black stats`. `[src/microcompact.ts:888]`
8. `incomplete:` `PI_BLACK_WARM_MIN_RECLAIM_TOKENS` is documented and read but absent from `SETTINGS_SPECS`, so `/pi-black settings` cannot set it. `[src/settings.ts:20, src/microcompact.ts:52]`
9. `bug:` `isSupportedPiVersion` rejects prereleases and hard-throws at load (`1.9.0-beta.1`), contradicting "no upper version limit, future releases trusted". Accept prereleases >= minimum. `[src/compatibility.ts:13]`

### Simplifications

10. `shrink:` six copies of the "scan branch backwards for a custom entry" loop -> one `latestCustomEntry(branch, type)`. −75 lines. `[src/cache-ttl.ts:20, src/claude-code-protocol.ts:699, src/files-api.ts:29, src/microcompact.ts:313, src/prefix-stabilizer.ts:139, src/telemetry.ts:27]`
11. `shrink:` telemetry keeps a full global copy of per-session state only as a fallback for `sessionId === undefined`, which Pi never passes (pi-agent-core sends `sessionId: this.sessionId`). Require sessionId, delete the parallel fields. −65 lines. `[src/telemetry.ts:578,728,807]`
12. `shrink:` `estimateValueTokens` and `estimateTokensFromValue` are the same function; keep one. −18 lines. `[src/cache-optimizer.ts:94, src/telemetry.ts:294]`
13. `native:` replace `bytesToHex` loop with `Buffer.from(digest).toString("hex")`. `[src/claude-code-protocol.ts:287]`
14. `delete:` `FilesApiImageOffloader.clear()` is never called; `reset()` covers it. `[src/files-api.ts:425]`
15. `delete:` `cchHashInput`, `XxHash64Hasher`, `xxHash64` are re-exported only for tests; import `src/cch.ts` directly. `[src/claude-code-protocol.ts:42]`
16. `shrink:` three hand-rolled flag parsers duplicate `isEnabledFlag` / `isDisabledFlag` (`resolveContextWindowCap`, `resolveMaxIdleWarmPings`, `resolveWarmMicrocompactEnabled`); local `isFlagEnabled` is a fourth. −12 lines. `[src/anthropic-provider.ts:29, extensions/pi-black.ts:60,89, src/microcompact.ts:30]`
17. `shrink:` `stream` and `streamSimple` repeat the OAuth/model-cap branch verbatim; extract one helper. −14 lines. `[src/anthropic-provider.ts:118,145]`
18. `yagni:` `maxSummaryTokens`, `minSummaryTokens`, `promptOverheadTokens` are config-file-only knobs with no documented setter; keep constants or expose them. `[src/prefix-cache.ts:20-40]`

## Documentation vs code

- `ENHANCEMENTS.md` §8 says "14/14 files, 106/106 tests" (now 15 files, 138 tests).
- `ENHANCEMENTS.md` §3 says effort steps down at 75% utilization; code uses 80%.
- `src/cch.ts:160` states the cch oracle values are 2.1.295 captures while README sells 2.1.336 wire parity. The 2.1.336 algorithm was verified during this audit, but the repo does not record that evidence.
- README says only OAuth requests are transformed; extension-level hooks ignore auth type (finding 6).
- README says `PI_BLACK_CONTEXT_WINDOW_CAP` needs `/reload`; the cap is resolved per call, though Pi caches its model list, so the doc is approximately right.

## Totals

completion blockers: 6; net: −195 lines, −0 deps possible.

## Resolution (applied this session)

Corrections to this audit (empirically re-checked):

- **Finding 3 is not a bug.** `test/audit-fixes.test.ts:445` asserts `resetSavedSettings` deletes `PI_BLACK_CACHE_TTL`; clearing the live env override is required intent, not a defect. Reclassified, not fixed.
- **Finding 7 cites the wrong command.** `dedup_reads` surfaces in `/pi-black` (`formatStatus`) and `/pi-black audit` (`formatAudit`), not `/pi-black stats` (which reads `stats-ledger`).
- **Finding 1 is understated.** A forced-first-party capture of native 2.1.336 `cli` (via `_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL=1`) shows the main-turn header also carries `cc_workload`, `cc_is_subagent`, `cc_prev_req` (all after `cch`), and every prompt/turn field is gated on `firstParty && ba()`. Interactive `cli` uses `cc_turn_origin=human`; the sdk entrypoint uses `sdk` with different index counting.

Fixed and verified (`npm run check` + `npm run probe:pi -- --audit`, real Pi sessions):

- **Finding 1 (partial)** — `buildClaudeCodeBillingHeader` now appends `cc_prompt_id`/`cc_turn_origin`/`cc_prompt_index`/`cc_turn_index` on human prompts (gated by `PI_BLACK_BILLING_ATTRIBUTION`, default on); `cch` still recomputes over the extended body. Tool-result continuations do not increment the approximate indexes. The additional native fields recorded above are documented as known differences rather than invented.
- **Finding 2** — `cch` idempotency regex de-anchored (`src/cch.ts:387`); native-shaped headers with fields after `cch` no longer throw.
- **Finding 4** — reset-all now clears the legacy top-level `prefixCacheCompaction` section.
- **Finding 6** — the microcompact/thinking/prefix-cache mutating hooks are gated on `ModelRegistry.isUsingOAuth` (`isNonOAuthAnthropicContext`); API-key and non-Anthropic requests are left untouched.
- **Finding 7** — image dedup has its own `duplicateImagesCollapsed` counter and subtracts the pointer tokens.
- **Finding 8** — `warmMinReclaimTokens` added to `SETTINGS_SPECS`.

Not addressed (out of the approved scope): finding 5 (a CI-committable 2.1.336 oracle is blocked by SECURITY — a full native body embeds the private system prompt; the 2.1.336 cch algorithm was instead confirmed live and recorded at `src/cch.ts:160`), finding 9 (prerelease rejection is a tested contract), simplifications 10–18, The standalone-binary `patches/` port of findings 1–2 is included in `patches/0008`.
