## Summary & Linked Issue

<!-- Summarize what changed and why. Use "Closes #N" only when this PR completes issue #N; otherwise use "Refs #N". -->

- Change:
- Issue: Refs #

## User-visible changes

<!-- Describe behavioral, CLI, or UI changes a user will notice, or write "None". -->

None

## Verification checklist

- [ ] `pnpm format:check`
- [ ] `pnpm lint`
- [ ] `pnpm typecheck`
- [ ] `pnpm build`
- [ ] `pnpm test`
- [ ] `pnpm test:stories`
- [ ] `pnpm test:v02`
- [ ] `pnpm test:v03`
- [ ] `pnpm test:v04`
- [ ] Electron suites (required when touching UI, Desktop, TeX, or Manuscript; prefix with `xvfb-run -a` on Linux):
  - [ ] `node test/desktop-review.ts`
  - [ ] `node test/v05-acceptance.ts`
  - [ ] `node test/v063c-acceptance.ts`
  - [ ] `node test/v063d-acceptance.ts`
  - [ ] `node test/v063e-acceptance.ts`

<!-- If local verification differs from CI, attach the raw failure log rather than retrying silently. -->

## 3-OS CI & Policy Reminders

- Pull requests merge only after 100% green CI across `ubuntu-latest`, `windows-latest`, and `macos-latest`.
- Default harness permission mode remains `supervised` (`delegate <= parent`), never `full`.
- `conformancePassed` (deterministic protocol conformance) and `liveVerified` (real vendor CLI streaming) remain strictly separated.
- User story traceability (`US-xxx` tags), `README.md` (`# User Stories` preserved intact), and EN/RU documentation parity (`requirements/` and `requirements-ru/`) are updated when affected.
- `pnpm-lock.yaml` is updated cleanly in the same PR if dependencies change (CI runs `pnpm install --frozen-lockfile`).
- No secrets, tokens, or `release/` workstation probe artifacts are committed.
