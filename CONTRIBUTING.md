# Contributing to ADEPT Science

Thank you for helping. This page covers the setup, the checks every change must pass, and the project rules that a
review will hold you to. Start with the **Quickstart** and **Architecture** sections of the [README](README.md).

## Setup

- **Node.js `>=24.12 <25`** (the `engines` range in `package.json`). Use Node 24: the code relies on Node 24's native
  TypeScript type stripping and `node:sqlite`. On Node 22 several tests fail with `ExperimentalWarning` output; that is
  the wrong Node version, not a bug.
- **pnpm `11.25.0`**, pinned in `package.json` (`corepack enable` picks it up).
- **Python 3** with `science/requirements.txt`.
- **Windows only:** a Rust toolchain for the sandbox helper (`pnpm build:win-sandbox`).
- **Linux only:** `bubblewrap` for the sandbox tests, and `xvfb` (plus `dbus-x11`, `gnome-keyring` and
  `libsecret-tools` for the keychain tests) for the Electron suites. CI installs the same packages. In Linux
  containers, Electron refuses to launch as `root` unless `--no-sandbox` is passed; prefer running Electron suites as a
  non-root user under `xvfb-run -a`.
- **Linux memory and process caps** (`test/execution-sandbox-cgroup.test.ts`) need a systemd user manager with the
  `memory` and `pids` controllers delegated (the default on current systemd, including WSL2 with systemd). A
  desktop or ssh login session has one; a CI runner or a container usually does not. Without it the tests are
  skipped with the probe's reason. CI enables one with `loginctl enable-linger` and sets
  `ADEPT_REQUIRE_CGROUP_LIMITS=1`, which turns that skip into a failure.

```sh
pnpm install --frozen-lockfile
node node_modules/electron/install.js
python -m pip install -r science/requirements.txt
git config blame.ignoreRevsFile .git-blame-ignore-revs   # skip formatting-only commits in git blame
```

## Checks

Run these before you open a pull request. CI runs the same steps on `ubuntu-latest`, `windows-latest` and
`macos-latest`, and a pull request is merged only when all three are green. Pull requests that only touch `*.md`
files automatically take a fast docs-only CI path (~15 s) that runs `pnpm format:check` and (when `README.md`
changes) `pnpm test:stories` while keeping all three `verify (<os>)` checks active.

```sh
pnpm format:check   # Prettier; `pnpm format` rewrites the files
pnpm lint           # oxlint, see "Lint rules" below
pnpm typecheck
pnpm build
pnpm test           # unit and integration tests
pnpm test:stories   # User Story (US-xxx) traceability and coverage matrix
pnpm test:v02       # V-02 OS sandbox and frozen snapshot
pnpm test:v03       # V-03 host control plane and harness conformance
pnpm test:v04       # V-04 research graph, SymPy/SciPy/Pint and review
```

The Electron suites need a build first (`pnpm build`) and a display. On Linux, run them under Xvfb:

```sh
node test/desktop-review.ts        # Linux: xvfb-run -a node test/desktop-review.ts
node test/v05-acceptance.ts
node test/v063c-acceptance.ts
node test/v063d-acceptance.ts
node test/v063e-acceptance.ts
```

If a suite fails locally but passes in CI (or the other way round), say so in the pull request with the log. Do not
retry it until it passes and stay silent.

## Formatting and lint rules

- **Prettier** formats TypeScript, JavaScript, CSS, JSON, YAML and HTML (`.prettierrc.json`). Markdown is not
  formatted: the docs are edited by hand. Formatting-only commits, such as the one that formatted the whole
  repository, are listed in `.git-blame-ignore-revs` so that `git blame` skips them.
- **oxlint** (`.oxlintrc.json`) runs a focused rule set across the workspace:
  - `no-empty`: an empty block, including `catch {}`, needs a comment saying why ignoring the error is safe;
  - `typescript/no-explicit-any`: prefer `unknown` plus a check, or a real type;
  - `typescript/no-floating-promises` in `apps/server`: await the promise, handle its rejection, or mark it with `void`.

  `no-empty` and `typescript/no-explicit-any` are enforced as `error` in every workspace project except `test/`
  (where they remain `warn`).

- **TypeScript** (`pnpm typecheck`, which runs `tsc -b`): `tsconfig.base.json` holds the shared options, with
  `"strict": true` enabled globally across every workspace project (including `apps/web` and `test/`). Every package
  and app, and `src/`, `scripts/` and `test/`, has its own `tsconfig.json` with project references, and the root
  `tsconfig.json` lists them all. Output from vendor CLIs and the files they write is untrusted and changes between
  versions: parse it as `unknown` and read it with `field()` from `packages/harness/src/json-field.ts`, without
  casting it to a type. All 216 host RPC methods live in the typed method map in `packages/contracts/src/rpc/`
  (split by handler family and re-exported from `packages/contracts/src/rpc.ts`): each entry defines a params schema,
  a result type and its failure codes, the host refuses invalid params with `INVALID_REQUEST` before the method runs,
  and the clients' `request()` is typed. The comment in `rpc.ts` says how to add one. `RpcParams` and `RpcResult` in
  `apps/server/src/rpc-params.ts` are `any`, only for the places that do not know the method when they are compiled.
  Code that validates its params takes `Record<string, unknown>`, and new code should not add to that boundary. A new
  folder of TypeScript files needs a project of its own, or it is not checked. `tsc -b` writes only declarations, to
  `node_modules/.cache/tsc`; nothing reads them at runtime.

## Pull requests

- One focused change per pull request, against `main`. Pull requests are squash-merged, so the title becomes the
  commit message: use the conventional form (`fix(server): …`, `feat(web): …`, `docs: …`, `chore: …`).
- Use the checklist in `.github/pull_request_template.md`; `.github/CODEOWNERS` automatically assigns review ownership.
- Link the issue. Write `Closes #N` only when this pull request completes #N: GitHub closes the issue on merge.
- Describe what changed, why, how you tested it, and anything a user will notice (a **User-visible changes** section).
- Add a test that fails without your change for every bug fix, and tests for new behaviour. When implementing or
  expanding a User Story, tag the covering test with its `US-xxx` ID and update the status column in `README.md`
  `# User Stories` so `pnpm test:stories` stays green.
- Dependencies: CI installs with `pnpm install --frozen-lockfile`, so a new or updated dependency must come with its
  `pnpm-lock.yaml` change in the same pull request. Add dependencies only when they are needed.
- Never commit secrets, tokens, or `release/` workstation probe output.

## Project rules

These come from the architecture decisions; a pull request that breaks one will be asked to change.

- **Permissions:** the default harness permission mode is always `supervised` (`delegate <= parent`), never `full`.
- **Verification:** keep `conformancePassed` (deterministic protocol tests) and `liveVerified` (real vendor CLI
  streaming) apart, in code, UI and docs. Never report one as the other.
- **Package boundaries (ADR-001):** `packages/domain` has no Node I/O (`test/domain-purity.test.ts`); `apps/web` talks
  to the host only through its transport client; inside `apps/server` only `packages/storage` writes `.adept/`.
- **Storage:** the journal is written before projections are updated; the content-addressed store is immutable; one
  writer per project.
- **Localization:** every user-facing string goes into both `apps/web/src/i18n/en.json` and `ru.json`, never an inline
  `locale === "ru"` check.
- **README:** the `# User Stories` section of `README.md` stays intact (keep its `Implemented` / `Partial` / `Planned`
  status column in sync with `pnpm test:stories`). Keep the `Milestone Progress` table compact (1–2 lines per
  milestone or sub-milestone): update it when a milestone completes or when architecture, CLI commands, or setup steps
  change, rather than appending a paragraph per PR. Leave out squash commit SHAs (they are not known before merge).
- **Docs:** architecture and slice reports are kept in English and Russian. If your change affects one, say so in the
  pull request.

## Security issues

Do not describe an exploitable vulnerability in a public issue. Use GitHub's
[Private vulnerability reporting](https://github.com/artur-shaikhutdinov/ADEPT-Science/security/advisories/new)
(or contact [@artur-shaikhutdinov](https://github.com/artur-shaikhutdinov) privately) to coordinate disclosure.
