# ADEPT Science

**ADEPT Science** is a local-first, multi-harness **A**gent **D**evelopment **E**nvironment for the **P**hysical and **T**echnical Sciences (physics, engineering, computer science, and mathematics).

It provides a single host control plane for orchestrating AI coding/research agents alongside verifiable scientific computation (SymPy CAS, SciPy ODE, Pint SI units, MCP tools), OS-level sandboxes, immutable SHA-256 provenance, blind cross-harness adversarial review, and a shell-agnostic React web & Electron desktop workbench.

---

## Milestone Progress (3-OS CI Verified)

Every milestone is verified across **Windows (`windows-latest`), Linux (`ubuntu-latest`), and macOS (`macos-latest`)** in GitHub Actions:

| Milestone | Status | Delivered Scope | CI Workflow |
|---|---|---|---|
| **P0** | Complete | Local-first event journal, SHA-256 CAS, SQLite single-writer lock, crash-recovery boundaries, Electron vs Rust/WebView shell benchmark | [p0.yml](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/p0.yml) |
| **V-01** | Complete | Durable review decisions (`Accepted`/`Rejected`), conflict detection (`REVIEW_CONFLICT`), desktop/CLI agreement, client outbox reconciliation | [v01.yml](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/v01.yml) |
| **V-02** | Complete | Frozen dirty/untracked snapshots, OS sandboxes (`bwrap` Linux, `sandbox-exec` macOS, Win32 Job/AppContainer Windows), process-tree supervisor | [v02.yml](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/v02.yml) |
| **V-03** | Complete | User-level Host Control Plane (`apps/server` IPC + WS `v1`), 10 built-in harnesses + custom `acp:<slug>` registration, safe `supervised` default, conformance suite | [v03.yml](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/v03.yml) |
| **V-04** | Complete | Canonical research graph, segmented NDJSON journal, sharded CAS, `packages/science` (SymPy CAS + SciPy ODE + Pint SI + MCP stdio server), adversarial review objections | [v04.yml](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/v04.yml) |
| **V-05** | Complete | Shell-agnostic `apps/web` (React 19 + KaTeX + EN/RU i18n) + thin `apps/desktop` (Electron 45 over WS `v1`), workspace & terminal RPCs, legacy stack removal | [v05.yml](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/v05.yml) |
| **V-05.1** | Complete (`PR #14`–`#18`) | Real blind cross-harness `review.dispatch` (fail-closed), AST-safe SymPy worker, clean-room packaging (`dist/adept-win-sandbox.exe`, `PYTHONPATH`), `O(Δ)` warm open + `StreamHub`, real `node-pty` (`ConPTY`/`openpty`) + `@xterm/xterm` (5,000-line scrollback, UTF-8, replay-guard), isomorphic `contracts/browser.ts`, auto-injected `adept-mcp` & `PLAYBOOK.md`, `plan_gate`, `queue`/`steer`/`stop_unconfirmed`, Codex v2 (`thread/resume`, `item/*`, `turn/diff/updated`), `ThreadLease`, durable threads, `zustand` + `@base-ui/react` + `@xyflow/react` provenance graph | 15/15 3-OS CI |
| **V-05.2** | In Progress | Terminal & legacy-journal hotfixes (`PR-A`) followed by full T3 Code–grade visual design & UI/UX overhaul (`PR-B`) | — |
| **V-06** | Planned | Generalized `ResultManifest v2`, 4 end-to-end scientific tasks (Physics, Engineering/GUM+MC, Pure Math Lean 4 + Lean notebook, CS/ML neural-net comparison), streaming `.adept.tar.gz`, `SkillRegistry`, OS Keychain, Git Worktrees | — |
| **V-07** | Planned | `zh-CN` language pack, honest 10-harness qualification matrix (`conformancePassed` vs `liveVerified`), 3-OS Packaged Clean-Room Gate | — |

---

## Architecture

```text
packages/
  contracts/            # Zod v4 schemas, RPC v1 types (browser.ts = 0 node: imports; node.ts = SHA-256)
  domain/               # Pure deterministic reducers, research graph, stale propagation (0 Node I/O)
  storage/              # Segmented NDJSON journal, sharded SHA-256 CAS, O(Delta) SQLite index & writer lock
  execution/            # Frozen snapshots, OS sandbox drivers (bwrap / seatbelt / Win32 Job), supervisor
  harness/              # 10 built-in harness profiles + custom acp:<slug>, ACP/Codex/stream-json transports, plan_gate, ThreadLease
  harness-conformance/  # Deterministic cross-platform protocol conformance suite & mock agents
  science/              # Python science worker (AST-safe SymPy CAS, SciPy ODE, Pint SI) + MCP stdio server
apps/
  server/               # Single user-level Host Control Plane daemon (IPC + loopback WS v1, node-pty, StreamHub, threads)
  web/                  # Shell-agnostic React 19 UI (zustand, @base-ui/react, @xyflow/react, @xterm/xterm, KaTeX, EN/RU)
  desktop/              # Thin Electron 45 shell connecting strictly over WS v1 (frameless dark/light titlebar)
```

### Security & Scientific Integrity Defaults
- **Default permission mode:** always `supervised` (`delegate <= parent`), never `full`.
- **Conformance vs Live verification:** deterministic protocol conformance (`conformancePassed`) is always reported separately from real vendor CLI execution (`liveVerified`).
- **Blind cross-harness review:** `review.dispatch` builds a frozen `EvidencePacket` (excluding author chat history and sibling reviews) and fails closed to `invalid` / `inconclusive` on malformed responses.
- **No `eval` in CAS:** `packages/science/python/science_worker.py` parses expressions through a strict Python `ast` whitelist with explicit symbol assumptions (`real` by default).

---

## Quickstart

### Prerequisites
- **Node.js** `24.12+` (24.x) and **pnpm** (`11.25.0`, pinned in `package.json`)
- **Python 3** with scientific dependencies:

```sh
pnpm install --frozen-lockfile
node node_modules/electron/install.js
python -m pip install -r science/requirements.txt
```

### Build, Typecheck & Test

```sh
pnpm typecheck          # TypeScript strict check (tsc --noEmit)
pnpm build              # Bundle desktop, host-daemon, CLI, science-mcp, web UI, Win sandbox & node-pty
pnpm test               # Run all unit, storage, sandbox, conformance, clean-room & i18n tests
pnpm test:v02           # V-02 OS sandbox & frozen snapshot acceptance
pnpm test:v03           # V-03 Host control plane & multi-harness conformance acceptance
pnpm test:v04           # V-04 Research graph, SymPy/SciPy/Pint & adversarial review acceptance
pnpm test:v05           # V-05 Electron 45 E2E acceptance (EN/RU, KaTeX, Needs You, PTY, review)
```

### Run Web UI, Desktop App & Portable Build

```sh
pnpm web                # Launch Host Control Plane + open apps/web in browser
pnpm desktop            # Launch thin Electron 45 desktop app
pnpm package            # Build desktop package via electron-builder
```

### CLI Inspection & Harness Probing

```sh
node src/cli.ts host-info
node src/cli.ts host-open /path/to/project
node src/cli.ts harness-list
node src/cli.ts harness-probe
node scripts/probe-catalog.ts --live --only codex,kimi,minimax,deepseek,antigravity
```

---

## License

MIT
