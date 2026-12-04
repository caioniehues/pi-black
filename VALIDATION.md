# Pi Black validation report

Validated commit: `8a89c76` (working tree initially contained only untracked `AGENTS.md` and `AUDIT.md`).
Validation date: 2026-12-04 UTC.
Versions: Pi Coding Agent 1.8.0, Claude Code 2.1.336, Node 24.23.0.

This report reviews `AUDIT.md`; it does not fix the findings. All provider interactions in the final checks used synthetic credentials and a server bound to `127.0.0.1`.

## Reproduce

```sh
npm run check
npm run probe:pi
npm run probe:pi -- --audit
npm run probe:cc
```

`probe:pi` creates real Pi `AgentSession` instances with Pi Black loaded. A loopback HTTP server scripts three Anthropic SSE responses per session: one screenshot tool call, three more screenshot calls, then a final text response. It runs once with a synthetic OAuth token and once with a synthetic API key.

`--audit` adds assertions that guard the audit fixes. A passing audit run means those fixes hold. Any failed check exits nonzero.

## Results

| Check | Result | Evidence |
| --- | --- | --- |
| TypeScript and unit suite | PASS | `tsc --noEmit`; 15 test files, 138 tests |
| Real Pi OAuth session | PASS | Three requests completed; final assistant text `PROBE_OK` |
| OAuth billing and session identity | PASS | Billing block, populated `cch`, and `metadata.user_id` present |
| Captured OAuth checksum | PASS | Recomputed from captured wire body; matched on every run |
| OAuth headers and thread suppression | PASS | `claude-cli/2.1.336`, `x-app: cli`; no request `thread` field |
| Real Pi API-key session | PASS | Three requests completed; no billing transform |
| API-key extension-hook isolation | DEFECT REPRODUCED | Duplicate-image pointer appears despite API-key provider bypass |
| Native billing prompt fields | DEFECT REPRODUCED | `cc_prompt_id`, `cc_turn_origin`, `cc_prompt_index`, `cc_turn_index` absent |
| Duplicate pointer after image eviction | DEFECT REPRODUCED | Original image becomes an omission tombstone; pointer still says “already in context” |
| Native-shaped cch idempotency | DEFECT REPRODUCED | Fields after `cch` cause `invalid cch billing value` |
| Reset-all legacy setting | DEFECT REPRODUCED | Active legacy prefix-cache setting survives reset |
| Native 2.1.336 cch algorithm | PASS | Forced-first-party loopback capture; native value matched recomputation |

The live stale-pointer check explicitly invokes `microcompactMessages` from an inline Pi extension before the third request. It validates the production transformation against real Pi session messages; it does not claim that the normal cold-cache scheduler selected that turn.

## Confirmed findings

1. **Stale duplicate-image pointers.** `src/microcompact.ts:498,888-892` can evict the original image while leaving a duplicate pointer that claims the image remains in context. Reproduced through a real Pi session with the forced sweep described above.
2. **Incomplete 2.1.336 billing header.** `src/claude-code-protocol.ts:310` omits the four native prompt/turn fields. A forced-first-party native capture contained all four after `cch`.
3. **Extension hooks are not OAuth-only.** `src/thinking-binding.ts:286` and `src/microcompact.ts:1057` run for Anthropic API-key requests, unlike the provider gate at `src/anthropic-provider.ts:118`.
4. **Reset-all preserves active legacy configuration.** `src/settings.ts:481` clears `settings` but leaves the recognized top-level `prefixCacheCompaction` fallback active.
5. **cch idempotency is delimiter-sensitive.** `src/cch.ts:387` accepts an existing checksum only at the end of the billing string. A native-shaped suffix throws. Headers ending at `cch` already work.
6. **Native cch evidence is not committed.** `test/cch-native-oracle.test.ts:10` still uses 2.1.295 values. The local algorithm comparison passed, but CI cannot repeat it from the repository.
7. **Image dedup corrupts read metrics.** `src/microcompact.ts:888` increments `duplicateReadsCollapsed` and counts the whole image as saved tokens without subtracting the replacement pointer.
8. **Warm reclaim threshold is not settable.** `src/microcompact.ts:48` consumes `PI_BLACK_WARM_MIN_RECLAIM_TOKENS`, but `src/settings.ts:20` does not expose it through `/pi-black settings`.
9. **Additional wire-parity difference.** In the forced-first-party capture, native `system[1]` had no `cache_control`; Pi Black emitted `ephemeral`. The current gateway-mode probe does not compare this.

## Corrections to AUDIT.md

- **Reset env deletion is intentional.** `src/settings.ts:472,478` clears live overrides so reset-to-default takes effect. `test/audit-fixes.test.ts:436` requires this. Preserving the env value would keep the old setting effective. The parent shell is not modified.
- **`/pi-black stats` does not show `dedup_reads`.** The counter inflation affects `/pi-black` and `/pi-black audit`. `/pi-black stats` displays aggregate saved tokens through `src/stats-ledger.ts:174`.
- **Prerelease rejection is an explicit test contract.** `test/extension.test.ts:38` requires rejecting `1.8.0-beta.1`. Changing this behavior requires a product decision and an updated assertion.
- **The six entry scans are not identical.** `src/cache-ttl.ts:20` stops at a malformed latest entry; `src/telemetry.ts:25` skips malformed entries. A shared loop must preserve that distinction.
- **Telemetry globals are not only an undefined-session fallback.** They feed `snapshot()` at `src/telemetry.ts:1042`. Removing them requires replacing that behavior, not merely deleting fields.
- **The flag parsers are not interchangeable.** Two also parse numeric limits, and warm microcompaction accepts additional aliases.
- **Prefix-cache token knobs are tested configuration.** `test/prefix-cache.test.ts:65` exercises `maxSummaryTokens`; the audit does not establish that these knobs are unused.

Valid simplification candidates remain audit findings 12, 13, 14, 15, and 17. The audit's aggregate `-195` line estimate is not substantiated.

## Safety note

During probe development, the first SDK configuration omitted Pi's provider `baseUrl` override. Pi routed one request to the real Anthropic endpoint using the synthetic token; it was rejected with HTTP 401. No valid credential was used. The final probe writes the documented `models.json` provider override and was rerun successfully against loopback only.

## Limits

- Subscription billing is not observable from the client and remains unverified.
- The live probe covers OAuth/API-key request handling, image dedup, and microcompaction transformation. It does not exercise OAuth refresh, real provider billing, or every extension lifecycle path.
- No production source was changed by this validation work.

## Update: finding 9 confirmed + fixes applied (follow-up session)

**Finding 9 is confirmed empirically.** A forced-first-party capture of native 2.1.336 `cli` (`_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL=1`, loopback, synthetic token) shows the main-turn system array as `[billing (no cache_control), AGENT_SDK prompt (no cache_control), big prompt {"type":"ephemeral","scope":"global"}, trailing {"type":"ephemeral"}]`. Pi Black marks `system[1]` (the AGENT_SDK prompt) `ephemeral` and does not use `scope:"global"`. The passing `probe:cc` parity assertion is gateway-mode, where the billing block is absent and indices shift — so both observations hold. This parity gap is **not fixed** (out of the approved scope); the same capture also confirmed finding 2 (billing attribution).

**Fixes applied and re-validated** (`npm run check` → unit suite; `npm run probe:pi -- --audit` → real Pi OAuth + API-key sessions): confirmed findings 2 (billing attribution now emitted, gated by `PI_BLACK_BILLING_ATTRIBUTION`), 4 (reset-all clears legacy), 5 (idempotency), 7 (dedup counter split out), 8 (`warmMinReclaimTokens` exposed), and audit finding 6 (hooks gated on `isUsingOAuth`). The probe's `--audit` checks were flipped from reproducing the defects to guarding the fixes; `captured OAuth cch recomputes` still passes with attribution present, proving `cch` covers the new bytes.

**Not addressed (out of scope):** the stale duplicate-image pointer (this report's finding 1 — distinct from the finding 7 counter bug; the original image can still be evicted while the pointer claims it is in context) and the `system[1]` cache_control / `scope:"global"` gap (finding 9). The standalone-binary billing/cch port is included in `patches/0008`.
