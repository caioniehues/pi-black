# AGENTS.md

My public fork of `paoloanzn/pi-black`: Anthropic OAuth requests go out the way Claude Code 2.1.336 sends them, so they bill to a Claude subscription. My installed Pi loads it via `git:github.com/caioniehues/pi-black` (`~/.pi/agent/git/github.com/caioniehues/pi-black`, synced with `pi update --extension git:github.com/caioniehues/pi-black`). This repo also keeps the standalone-binary build, its patch series, and releases.

## Commands

```bash
npm ci --ignore-scripts
npm run check            # tsc --noEmit + vitest (146 tests); CI runs it against Pi 1.8.0
./scripts/verify.sh      # the patch series against a prepared Pi source (CI's `verify` job; slow, needs bun and system libs)
```

- See `BUILD.md` for the standalone build, `RELEASE.md` for releases, and `SECURITY.md` before touching identity or token handling.

## Rules

- Never print, log or commit tokens, `~/.claude.json` contents or captured request headers. Tests use fake transports only; don't add a test that calls the real API.
- Keep request shapes byte-compatible with Claude Code 2.1.336 (`cch` hashing, `cc_version`, entrypoint). A protocol change updates the oracles in `test/cch-native-oracle.test.ts` and the matching patch in `patches/`.
- Commit messages follow the history: conventional prefixes (`feat:`, `fix:`, `docs:`, `ci:`, `chore:`). Tags, releases and pushes only when I ask.
