# ADEPT Science

<p>
  <a href="https://github.com/artur-shaikhutdinov/ADEPT-Science/releases"><img src="https://img.shields.io/github/v/release/artur-shaikhutdinov/ADEPT-Science?include_prereleases&style=flat-square&labelColor=4a5160&color=2563eb" alt="Latest release" /></a>
  <a href="https://github.com/artur-shaikhutdinov/ADEPT-Science/blob/main/LICENSE"><img src="https://img.shields.io/github/license/artur-shaikhutdinov/ADEPT-Science?style=flat-square&labelColor=4a5160&color=34d399" alt="License" /></a>
  <a href="https://doi.org/10.5281/zenodo.25546839"><img src="https://img.shields.io/badge/DOI-10.5281%2Fzenodo.25546839-f87171?style=flat-square&labelColor=4a5160" alt="DOI 10.5281/zenodo.25546839" /></a>
</p>

**ADEPT Science** is a local-first, multi-harness <strong><ins>A</ins></strong>gent <strong><ins>D</ins></strong>evelopment <strong><ins>E</ins></strong>nvironment for the <strong><ins>P</ins></strong>hysical and <strong><ins>T</ins></strong>echnical Sciences (physics, engineering, computer science, and mathematics).

It provides a single host control plane for orchestrating AI coding/research agents alongside verifiable scientific computation (SymPy CAS, SciPy ODE, Pint SI units, MCP tools), OS-level sandboxes, immutable SHA-256 provenance, blind cross-harness adversarial review, and a shell-agnostic React web & Electron desktop workbench.

https://github.com/user-attachments/assets/096a489d-8bd9-4b72-ba30-d221c48e43ad

## Key Capabilities

- **Multi-harness AI orchestration:** 10 built-in AI coding/research harnesses plus custom `acp:<slug>` profiles behind a single local Host Control Plane (`216` typed RPC methods), with session resume, `Plan Gate` approval workflows, OS approval notifications, and native 3-OS Keychain credential isolation.
- **Verifiable scientific computation:** AST-safe SymPy CAS (no `eval`), SciPy ODE solvers, Pint SI dimensional analysis, JCGM 100/101 GUM + Monte Carlo metrology, weighted calibration fits, and an MCP stdio server exposing verified tools directly to agents.
- **OS-level sandboxes & project trust:** Isolated script, git, and TeX execution via `bubblewrap` + systemd cgroup v2 (`MemoryMax`/`TasksMax`) on Linux, `sandbox-exec` on macOS, and Win32 Job Objects + AppContainer on Windows, with host-enforced project trust (`ProjectTrustStore`) and sandboxed read-only `git`.
- **Tamper-evident provenance & blind cross-harness review:** Append-only NDJSON journal, sharded SHA-256 content-addressed store, epistemic research & change-impact graphs, immutable `EvidencePacket` blind review dispatch, and withdrawable audit-logged review decisions.
- **Scientific Workbench & large datasets:** Tabbed React 19 + Electron 45 workbench (EN/RU, Obsidian Dark / Crisp Paper Light) for inspecting plots, vector PDF export, virtualized multi-million-row observation tables, cross-project A/B comparisons, and built-in interactive tutorials.
- **Linked manuscripts & Zotero research library:** Versioned Markdown/LaTeX manuscript editor bound to verified results (explicit author approval before updating quoted numbers), 8 journal/conference LaTeX templates, sandboxed Tectonic PDF builds, built-in PDF.js reader, Crossref/DataCite/arXiv metadata checks, and conflict-safe Zotero Desktop/Web sync.
- **Safety & verification invariants:** Default harness permission mode is always `supervised` (`delegate <= parent`), never `full`; deterministic protocol conformance (`conformancePassed`) is always reported separately from real vendor CLI execution (`liveVerified`).

---

## Milestone Progress (3-OS CI Verified)

Completed milestones are verified across **Windows (`windows-latest`), Linux (`ubuntu-latest`), and macOS (`macos-latest`)** in GitHub Actions.

| Milestone | Status | Delivered Scope | CI |
|---|---|---|---|
| **P0** | Complete | Local-first NDJSON journal, SHA-256 CAS, SQLite single-writer lock, crash-recovery boundaries | [p0.yml](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/p0.yml) |
| **V-01 – V-04** | Complete | Durable review decisions & outbox (`V-01`); frozen snapshots & 3-OS sandboxes (`V-02`); Host Control Plane, 10 built-in + custom ACP harnesses & conformance suite (`V-03`); canonical research graph, SymPy/SciPy/Pint worker, MCP server & adversarial objections (`V-04`) | [ci.yml](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/ci.yml) |
| **V-05 – V-05.2** | Complete (`PR #14`–`#27`) | Shell-agnostic `apps/web` (React 19, KaTeX, EN/RU, `@xyflow/react`, `@xterm/xterm` + `node-pty`) + thin Electron 45 `apps/desktop`; blind cross-harness `review.dispatch`, `Plan Gate`, `ThreadLease`, Scientific Workbench, Evidence Inspector & A/B comparisons | [ci.yml](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/ci.yml) |
| **V-06.1** | Complete (`PR #28`–`#30`) | `ResultManifest v2`, `ReproducibilitySpec` & `adept rerun-verify`, epistemic research graph (`citation`, `dead_end`, `manuscript_fragment`) with typed stale propagation, JCGM 100/101 GUM + Monte Carlo metrology engine | [ci.yml](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/ci.yml) |
| **V-06.2** | Complete (`PR #31`–`#32`) | Host-persisted `HostConfigStore`, native 3-OS Keychain (`adept-win-keychain.exe` / `security` / `secret-tool`), per-harness env isolation, `StreamingSecretScrubber`, full-lifecycle `supervised` ceiling, portable conformance agents & 7-tab `SettingsView` | [ci.yml](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/ci.yml) |
| **V-06.3** | Complete (`PR #33`–`#45`, `#48`) | Task-scoped `Plan Gate` & revisions (`V-06.3-A`); V2 scientific store & manuscript bindings (`V-06.3-B`); indexed datasets, charts, fits & vector PDF export (`V-06.3-C`); Scientific Workbench & cross-project table comparisons (`V-06.3-D`); linked manuscripts, 8 LaTeX templates, Tectonic PDF, PDF.js reader & Zotero sync (`V-06.3-E`) | [ci.yml](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/ci.yml) |
| **V-06 Audit & Hardening** | Complete (`PR #47`, `#52`, `#54`, `#67`–`#214`) | Security hardening (`SEC-01`–`SEC-06`: `adept://app` scheme, Origin/Host allow-lists, Linux systemd cgroup v2 caps, sandboxed read-only `git` & `ProjectTrustStore`), `R0`–`R6` refactor (Prettier, `oxlint`, global `strict: true`, 216 typed RPC methods, modular `handlers/`, decomposed `App.tsx`, structured host logging), `v0.0.1` pre-release packaging (`PR #94`), withdrawable review decisions, persistent agent session resume, constant-`y` metrology hardening & fast docs-only CI | [ci.yml](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/ci.yml) |
| **V-06.4** | [PR #216](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/216) after [PR #215](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/215) | Skill pins and distribution policy, managed Git worktrees, reviewed transfers, scoped model relationships, ACP session binding, isolated Lean file checks and versioned notebooks with a shared center/inspector editor and isolated Python and Lean batches. Desktop previews pinned Python and Lean installation plans, shows staging progress and lets researchers reopen previous runs from Notebook Trace. Local IJulia and IRkernel profiles support staged validation, package comparison, activation and rollback. Clean notebook replay reports output and widget differences per cell. Live Python, Julia and R sessions track stale inputs. Named Python parameter copies retain their originating run and profile. Reviewed R profiles support CRAN version pins available through conda-forge. Lean can compile selected Mathlib imports in isolation. The US-086 acceptance scenario passed with all three Jupyter kernels on all three platforms. | [Three-OS CI passed at 712fa4f](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/runs/53151424030) · [Latest checks](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/216/checks) |
| **V-06.5 – V-06.6** | Planned | Streaming `.adept.tar.gz` transfers, 4 reference tasks (incl. Lean 4 & NumPy/PyTorch), and Manuscript Studio v2 | — |
| **V-07** | Planned | `zh-CN` UI localization, honest 10-harness qualification matrix (`conformancePassed` vs `liveVerified`), and audited 3-OS offline TeX distribution | — |

### Release Roadmap (`v0.0.1` → `v0.1.x`)

| Release | Status | Target Scope |
|---|---|---|
| **[`v0.0.1`](https://github.com/artur-shaikhutdinov/ADEPT-Science/releases/tag/v0.0.1)** | Published (`PR #94`) | Early research preview across 3 OSes (5 desktop downloads + `SHA256SUMS.txt`: Windows NSIS & portable, Linux AppImage, macOS arm64 & x64 DMGs); no bundled TeX kit |
| **`v0.0.2`** | Planned | Scientific suite (`V-06.4`–`V-06.6`: `SkillRegistry`, Git Worktrees, streaming `.adept.tar.gz`, 4 reference tasks), Manuscript Studio v2 (`MS.0`–`MS.11` + interim `MS.12`), MCP `threadId`/`sessionId` binding & typed `refines`/`exception` graph edges; no bundled TeX kit |
| **`v0.0.3`** | Planned | `V-07` candidate and first public release with audited offline TeX kit (`T0`–`T8` rights & clean-machine clearance, `zh-CN` UI, 10-harness qualification matrix, 9 self-contained downloads across 4 targets) |
| **`v0.1.0`** | Planned | First stable release: researcher feedback, UX/protocol stabilization, GPU hardware acceptance, applicability contracts for Git-native `Skills`, `claimed` vs `verified` ranking boundary, and anti-leakage holdout evals |
| **`v0.1.x`** | Planned | Maintenance releases, renewed distribution checks, and optional budgeted UCB/MCTS experiment search with HITL guardrails |

---

## Architecture

```text
packages/
  contracts/            # Zod v4 schemas & 216 typed RPC v1 methods split by handler family (browser.ts = 0 node: imports)
  domain/               # Pure deterministic reducers, epistemic graph, stale propagation & review rules (0 Node I/O)
  storage/              # Segmented NDJSON journal, sharded SHA-256 CAS, O(Delta) SQLite index & single-writer lock
  execution/            # Frozen snapshots, 3-OS sandboxes (bwrap + systemd cgroup v2 / seatbelt / Win32 Job + AppContainer), sandboxed read-only git
  harness/              # 10 built-in harness profiles + custom acp:<slug>, ACP/Codex/stream-json transports, Keychain, ModelHealthStore, Plan Gate, ThreadLease
  harness-conformance/  # Deterministic cross-platform protocol conformance suite & portable mock agents
  science/              # Python science worker (AST-safe SymPy CAS, SciPy ODE, Pint SI, JCGM GUM/MC) + MCP stdio server
apps/
  server/               # Local Host Control Plane daemon (IPC + loopback WS v1, modular handlers/, ProjectTrustStore, manuscripts, Zotero, node-pty)
  web/                  # Shell-agnostic React 19 UI (zustand, @base-ui/react, @xyflow/react, @xterm/xterm, KaTeX, PDF.js, EN/RU)
  desktop/              # Thin Electron 45 shell serving web via adept://app over WS v1 with OS approval notifications & save dialogs
src/                    # CLI (`adept`) for projects, science runs, citations, Zotero, manuscripts, trust & package verification
```

### System Overview

```mermaid
flowchart TB
  subgraph Clients["Clients"]
    desktop["Desktop App (apps/desktop · Electron 45 · adept://app)"]
    web["Research Workbench (apps/web · React 19)"]
    cli["Command Line (src/cli.ts · adept)"]
  end

  subgraph Host["Local Host Control Plane (apps/server)"]
    hostCore["Auth, WS/IPC & Project Registry"]
    hostHandlers["Typed RPC Handlers (216 methods)"]
    hostPapers["Manuscripts & Tectonic PDF"]
    hostRefs["Datasets, Citations & Zotero"]
  end

  subgraph Core["Shared Core (packages/)"]
    contracts["contracts (Zod v4 & RPC schemas)"]
    domain["domain (Pure reducers & graph)"]
    storage["storage (NDJSON journal, SHA-256 CAS, SQLite)"]
  end

  subgraph Engines["Execution & Science Engines (packages/)"]
    harness["harness (10 built-in + custom ACP)"]
    execution["execution (3-OS Sandboxes & safe git)"]
    science["science (SymPy, SciPy, Pint & MCP)"]
  end

  subgraph External["External Tools & Registries"]
    mcp["AI Tool Bridge (MCP stdio)"]
    pySci["Python Science Stack"]
    citations["Crossref, DataCite & arXiv"]
    zotero["Zotero Desktop / Web"]
  end

  desktop -->|"adept://app"| web
  web -->|"WS v1 + session token"| hostCore
  cli -->|"IPC / WS v1"| hostCore
  hostCore --> hostHandlers
  hostHandlers --> hostPapers
  hostHandlers --> hostRefs
  hostHandlers --> harness
  hostHandlers --> science
  hostHandlers --> execution
  hostPapers --> execution
  hostHandlers --> domain
  hostHandlers --> storage
  domain --> contracts
  harness -->|"MCP stdio"| mcp
  mcp --> science
  science --> pySci
  hostRefs --> citations
  hostRefs --> zotero
```

### Flow: AI Assistant Turn & Verified Computation

```mermaid
sequenceDiagram
  actor Researcher
  participant Web as "Workbench (apps/web)"
  participant Host as "Host Control Plane (apps/server)"
  participant Harness as "AI Harness (packages/harness)"
  participant Science as "Science Worker (packages/science)"
  participant Store as "Journal & CAS (packages/storage)"

  Researcher->>Web: Submit prompt or calculation task
  Web->>Host: Typed RPC over authenticated WS v1
  Host->>Harness: Start supervised turn (Plan Gate & approval checks)
  Harness->>Science: Call verifiable math / ODE / unit tool via MCP
  Science-->>Harness: Checked result, checks[] & artifacts
  Host->>Store: Append event to NDJSON journal + SHA-256 CAS
  Store-->>Web: Stream verified result, plot & provenance
  Web-->>Researcher: Render result, checks & approval controls
```

<details>
<summary>More workflows: Linked Manuscript PDF & Zotero Citation Sync</summary>

#### Flow: Linked Manuscript → Sandboxed Tectonic PDF

```mermaid
sequenceDiagram
  actor Author
  participant Web as "Manuscript Editor (apps/web)"
  participant Host as "Host & Manuscripts (apps/server)"
  participant Exec as "OS Sandbox (packages/execution)"
  participant Store as "Journal & CAS (packages/storage)"

  Author->>Web: Bind verified result or request PDF build
  Web->>Host: Save revision / compile manuscript RPC
  Host->>Host: Check result freshness & generate LaTeX bundle
  Host->>Exec: Compile PDF via Tectonic inside OS sandbox
  Exec-->>Host: Compiled PDF & build diagnostics
  Host->>Store: Commit revision, PDF & SHA-256 checksums
  Store-->>Web: Display updated PDF in built-in PDF.js reader
```

#### Flow: Citation Verification & Zotero Sync

```mermaid
sequenceDiagram
  actor Author
  participant Web as "References Panel (apps/web)"
  participant Host as "Citations & Zotero (apps/server)"
  participant Reg as "Crossref / DataCite / arXiv"
  participant Zot as "Zotero Desktop / Web"

  Author->>Web: Compare metadata or preview Zotero changes
  Web->>Host: Citation verify / Zotero sync preview RPC
  Host->>Reg: Query authoritative metadata by DOI / arXiv ID
  Reg-->>Host: Field diffs (reading confirmation stays manual)
  Host->>Zot: Preview & apply selected records, notes & collections
  Zot-->>Host: Versioned sync receipt (conflict-safe)
  Host-->>Web: Show field diffs, conflicts & updated library
```

</details>

### Security & Scientific Integrity Defaults
- **Default permission mode:** always `supervised` (`delegate <= parent`), never `full`.
- **Conformance vs Live verification:** deterministic protocol conformance (`conformancePassed`) is always reported separately from real vendor CLI execution (`liveVerified`).
- **Blind cross-harness review:** `review.dispatch` builds a frozen `EvidencePacket` (excluding author chat history and sibling reviews) and fails closed to `invalid` / `inconclusive` on malformed responses.
- **No `eval` in CAS:** `packages/science/python/science_worker.py` parses expressions through a strict Python `ast` whitelist with explicit symbol assumptions (`real` by default).

---

## Quickstart

### Prerequisites
- **Node.js `24.12+`** (`>=24.12 <25` in `package.json`, required for native TypeScript type stripping and `node:sqlite`) and **pnpm `11.25.0`** (`corepack enable` picks up `packageManager`).
- **Python `3.12+`** (CI runs `3.14`) in a virtual environment (`venv`) for the scientific worker (`science/requirements.txt`).
- **Linux:**
  - `bubblewrap` (`bwrap`) for OS sandbox execution and tests (`sudo apt-get install -y bubblewrap`). On Ubuntu 24.04+, unprivileged user namespaces may require `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`.
  - `xvfb`, `dbus-x11`, `gnome-keyring`, and `libsecret-tools` for Electron E2E and keychain tests (run Electron suites under `xvfb-run -a`).
  - A `systemd` user manager with delegated `memory` and `pids` cgroup v2 controllers for `test/execution-sandbox-cgroup.test.ts` (CI enables lingering and sets `ADEPT_REQUIRE_CGROUP_LIMITS=1`).
  - Electron sandbox permissions: non-root setups configure `node_modules/electron/dist/chrome-sandbox` as `root:root` mode `4755` (as CI does); when running Electron as `root` inside containers/CI without SUID `chrome-sandbox`, `--no-sandbox` is required.
- **Windows:**
  - Rust toolchain (`cargo`) + `pnpm build:win-sandbox` to build `adept-win-sandbox.exe` (when Cargo output is absent, `scripts/build.mjs` also supports a `.NET Framework` `csc.exe` fallback for `AdeptWinSandbox.cs`).

```sh
pnpm install --frozen-lockfile
node node_modules/electron/install.js
python -m venv .venv
# Activate .venv (Linux/macOS: . .venv/bin/activate | Windows PowerShell: .venv\Scripts\Activate.ps1)
python -m pip install -r science/requirements.txt
```

### Build, Typecheck & Test

See [CONTRIBUTING.md](CONTRIBUTING.md) for the checks a pull request must pass and the project rules. Markdown-only PRs take a fast CI path (~15 s) that runs Prettier formatting and (when `README.md` changes) the story-coverage traceability check while keeping all three `verify (<os>)` checks active.

```sh
pnpm format:check       # Prettier formatting check (pnpm format rewrites)
pnpm lint               # oxlint: no-empty & no-explicit-any (error everywhere except test/), no-floating-promises (apps/server)
pnpm typecheck          # tsc -b over all workspace projects (strict: true everywhere, including apps/web and test/)
pnpm build              # Bundle desktop, host-daemon, CLI, science-mcp, web UI, Win sandbox & node-pty
pnpm test               # Run all unit, storage, sandbox, conformance, clean-room & i18n tests
pnpm test:stories       # Verify User Story (US-xxx) traceability and coverage matrix
pnpm test:v02           # V-02 OS sandbox & frozen snapshot acceptance
pnpm test:v03           # V-03 Host control plane & multi-harness conformance acceptance
pnpm test:v04           # V-04 Research graph, SymPy/SciPy/Pint & adversarial review acceptance
pnpm test:v05           # V-05 Electron 45 E2E acceptance (EN/RU, KaTeX, Needs You, PTY, review; Linux: xvfb-run -a)
```

### Run Web UI, Desktop App & Portable Build

```sh
pnpm web                # Launch Host Control Plane + open apps/web in browser
pnpm desktop            # Launch thin Electron 45 desktop app
pnpm package            # Build desktop package via electron-builder
```

### Isolated project checks in V-06.4

In Desktop, use **Research skills → Git library** in a trusted project. Enter a library ID and a local Git repository path or an HTTPS or SSH URL without credentials. Review the commit, file hashes and permission changes, then activate the version. Activation leaves existing pins unchanged. A directory transfer records archived files, external references and required approvals in `snapshot.json`. Import checks that report against the journal. Execution trust stays local.


In Desktop, open a saved notebook in a trusted project, choose R or Julia and expand **Manage environments**. Review the package plan, download and test a separate version, inspect the changes and explicitly switch the host default. Installed versions remain available for rollback. Only local IPC can change the environment.

Review Julia 1.13.3 and the pinned IJulia 1.34.5 dependency trees with `pnpm adept environment plan julia`. Stage the approved distribution with `pnpm adept environment install julia PLAN_SHA256`, inspect `pnpm adept environment diff julia ID` and switch with `pnpm adept environment activate julia ID`. Preparation requires network access. The reference profile uses its own depot and disables package build scripts.

For a new pure R package in a local directory, run `pnpm adept environment source r DIRECTORY`. Review its source inventory, version and active R profile. Repeat the command with the returned plan SHA-256 as the final argument to build without network access. The installer accepts up to 1 MiB of sources, requires dependencies in the base profile and refuses replacements or native compilation. Inspect the new version with `pnpm adept environment diff r ID` before activation.

To prepare a local R kernel, review the conda-forge package list from `pnpm adept environment plan r`. Use its digest with `pnpm adept environment install r PLAN_SHA256`. This stages a new profile without changing the active one. Inspect the returned ID with `pnpm adept environment diff r ID`, then run `pnpm adept environment activate r ID` to switch. An existing prefix can also be registered with `pnpm adept notebook register-r PREFIX`.

For R 4.6.2, `pnpm adept environment plan r PATH_TO_RENV.LOCK` resolves CRAN package versions against conda-forge. Review the lock hash, package list and archive hashes before installing by plan digest. This mode checks installed DESCRIPTION records against the requested names and versions. It does not execute project hooks or fetch custom repositories. It requires matching conda-forge builds and does not reproduce CRAN archive bytes.

Run `pnpm adept lean install` to prepare Lean and Lake. A private elan home verifies both tool paths without changing your default toolchain. If the project contains `lean-toolchain`, its contents must match `leanprover/lean4:v4.37.1`. Existing Lean installations acquire their Lake digest from the checked release archive. For a local project with an entry point and one imported module, run

```sh
pnpm adept lean lake /path/to/project Check.lean lakefile.toml Model.lean
```

For Mathlib 4.37.1, review `pnpm adept lean mathlib` and run `pnpm adept lean mathlib PLAN_SHA256` to cache its nine hashed source archives. Desktop exposes this review under Lean → Mathlib sources. Run `pnpm adept lean lake-mathlib /path/to/project Demo.lean lakefile.toml` with a simple default `lean_lib` configuration. The isolated compiler builds the imports from source each time. Start with `import Mathlib.Data.Nat.Init`. Large import trees may exceed the ten-minute compiler budget. Custom package build scripts, precompiled caches and a full `import Mathlib` are outside this tested path. Notebook cells still use the base Lean profile.

List each required module explicitly with a relative path. The command stages the selected sources in a fresh sandbox with no network or existing `.lake` cache. The report includes the tool and source hashes, compiler diagnostics and elapsed time. A successful build alone does not certify a theorem. For simple Windows TOML libraries with default settings, ADEPT runs a driver under `lake env` with piped compiler input. Projects with custom options use the standard Lake build path, which may fail if Windows Server denies the sandbox access to the null device.

For exploratory Python, R and Julia sessions, start a kernel from the current cell. Subsequent cells can use its memory for up to three minutes. Executions record their predecessor and warn about changed input cells. Stop the kernel and run all cells cleanly to capture or propose a scientific result. The CLI equivalent is `adept notebook live PROJECT VERSION ENGINE CELL new`. Replace `new` with the previous run ID to continue. Inspect `adept notebook session PROJECT` and stop with `adept notebook cancel PROJECT LAST_RUN_ID`.

After capturing a notebook run, execute every code cell of the saved copy in a clean kernel. When outputs and widget settings match exactly, submit the replay from the notebook panel or with `pnpm adept notebook propose PROJECT VERSION_ID RUN_ID`. The resulting V2 artifact contains the recorded outputs. A separate author decision is required before using it as an accepted manuscript source.

A new snapshot has its own binding by default. To revise a published notebook result, choose the accepted result in the panel or append `--replaces NB-ATTEMPT_UUID` to the proposal command. Use the same kernel type. Submission marks the previous result and its linked text stale. Review the replacement, then review the manuscript diff and confirm the text update separately.

### CLI Inspection & Harness Probing

```sh
pnpm adept host-info
pnpm adept host-open /path/to/project
pnpm adept harness-list
pnpm adept harness-probe
pnpm probe:harnesses -- --live --only codex,kimi,minimax,deepseek,antigravity
```

---

# User Stories: Scientific ADE for engineering, computer, and physical-mathematical sciences

**Format:** epic → stories with an ID, a role, acceptance criteria (AC), a MoSCoW priority, and a source of inspiration (which product does this today). Boundaries: **lab equipment management is excluded**; computational experiment and experimental data management, experiment theory, and mathematical statistics are in the core.

**Roles:** **Researcher** (PI/author, sets tasks, checks results); **Computational Scientist** (grad student/postdoc/analyst: code, runs, data); **Reviewer** (co-author/expert/supervisor: verification of conclusions and manuscripts); **Admin** (IT support for the group/institution); **Research Group** (a team of 1–25 people).

---

## E0. Environment and onboarding

- **US-001 (Must)** · `Implemented` · Researcher · "As a researcher, I want to install the ADE with a single command and start a session without cloud accounts, so that I can work locally from day one." Acceptance criteria: installation ≤10 min (desktop/CLI); first chat+terminal+files without external services; data never leaves the machine. Source: OpenResearch (local-first), OpenChamber.
- **US-002 (Must)** · `Partial` · Researcher · "As a researcher, I want the project to be a git repository holding all artifacts, so that the entire research history is versionable and portable." Acceptance criteria: project initialization creates a repo with an artifact convention; every meaningful step → a commit. Source: OpenResearch (project=repo), the PhysicsIntern pattern.
- **US-003 (Should)** · `Partial` · Admin · "As an admin, I want to manage environment policies (tool allowlists, network restrictions, custom relays) from a single policy file, so that I can roll the ADE out across an organization." Acceptance criteria: the policy file can be applied via Jamf/Intune-like tooling; restrictions are enforced on both client and server. Source: OpenChamber enterprise policy.json, T3 managed policy.
- **US-004 (Should)** · `Planned` · Researcher · "As a researcher, I want to keep working from a phone/another device (approvals, log reading, steering), so that I am not tied to the workstation during long runs." Acceptance criteria: secure device pairing; the mobile client shows sessions, logs, and approval queues. Source: OpenChamber (Private Relay), T3, Orca.

## E1. Problem statement and research plan

- **US-010 (Must)** · `Implemented` · Researcher · "As a researcher, I want to turn a vague problem statement into a structured plan (questions, hypotheses, success criteria), so that the agent works against explicit goals rather than fantasies." Acceptance criteria: the plan artifact is versioned; the agent confirms its understanding of the plan before execution; plan changes are tracked. Source: Claude Science (plan review), PhysicsIntern research-plan.
- **US-011 (Must)** · `Implemented` · Researcher · "As a researcher, I want the agent to propose a plan but not start execution without my confirmation, so that a human stays in the loop." Acceptance criteria: plan→approve→execute; rejecting a plan is cheap (a new revision). Source: all ADEs (Plan/Build), Prism Keep/Undo.
- **US-012 (Should)** · `Planned` · Researcher · "As a researcher, I want to set a 'goal line' (goal) with a verifiable criterion, so that the agent moves toward the result autonomously, turn by turn." Acceptance criteria: an independent checker evaluates the criterion every turn; done/blocked/continue statuses; token budgets. Source: OpenChamber Session Goals, T3 `/goal`.
- **US-013 (Should)** · `Planned` · Researcher · "As a researcher, I want to record milestones — results that change the research plan — so that the research log stays surveyable." Acceptance criteria: a milestone artifact with links to runs/evidence. Source: OpenResearch `orx milestone`.

## E2. Literature work

- **US-020 (Must)** · `Partial` · Computational Scientist · "As a computational scientist, I want to search arXiv/alphaXiv/OpenAlex (and ADS/INSPIRE) right from the session, so that I do not switch between windows." Acceptance criteria: search→list with metadata; the PDF opens in a preview; results are saved into the project library. Source: OpenResearch `orx discover`, Claude Science OpenAlex/arXiv, Prism.
- **US-021 (Must)** · `Implemented` · Computational Scientist · "As a computational scientist, I want the agent to cite only sources it has actually read, with the specific location, so that hallucinated references are ruled out." Acceptance criteria: a 'read before relying on it' contract; a citation without a read is blocked/flagged. Source: OpenResearch citation contract; accounts for the 3–13% hallucination rate of Claude Science (width.ai).
- **US-022 (Should)** · `Implemented` · Computational Scientist · "As a computational scientist, I want to maintain a project library (papers, notes, highlights) with BibTeX export, so that the bibliography assembles automatically." Acceptance criteria: .bib export without manual edits; Zotero sync (Should+). Source: OpenResearch library, Prism (Zotero).
- **US-023 (Should)** · `Partial` · Researcher · "As a researcher, I want the literature review to be a versionable artifact with claims traced back to sources, so that the review survives staff turnover." Acceptance criteria: every claim in the review carries a link to a source/page. Source: Claude Science reviewer, OpenResearch lit-review skill.
- **US-024 (Could)** · `Planned` · Computational Scientist · "As a computational scientist, I want to subscribe to new preprints on a topic, so that a digest arrives in the environment." Acceptance criteria: subscription on request; a digest with bookmarked quotes. Source: the alphaXiv ecosystem.
- **US-025 (Could, rev.2)** · `Planned` · Computational Scientist · "As a computational scientist, I want support for a systematic review protocol (PRISMA-like: inclusion criteria, screening, flow diagram), so that reviews withstand methodological criticism." Acceptance criteria: the protocol is an artifact; screening decisions are logged; the PRISMA flow is generated automatically. Source: gap — Claude Science does not explicitly support PRISMA (external cross-check).
- **US-026 (Should, rev.2)** · `Planned` · Computational Scientist · "As a computational scientist, I want smart collections of papers populated automatically by declarative criteria, so that the project library grows on its own." Acceptance criteria: the collection criteria are an artifact; every new hit comes with a justification of the match. Source: OpenResearch Smart Collections [U], external report.

## E3. Analytical derivations

- **US-030 (Must)** · `Implemented` · Computational Scientist · "As a computational scientist, I want to carry out symbolic derivations in a CAS (SymPy/GAP/Maxima) as a first-class tool with identity verification, so that derivations are verified by the machine rather than by eye." Acceptance criteria: a CAS session with the listing saved; identity verification → an [OK/FAIL] report among the artifacts; CAS results are included in the provenance. Source: **no one** (gap); user practice (GAP/SymPy, EVIDENCE/).
- **US-031 (Must)** · `Implemented` · Computational Scientist · "As a computational scientist, I want every step of a derivation to reference a verifiable basis (symbolic verification, numerical cross-check, literature), so that a claim never 'hardens' without proof." Acceptance criteria: evidence type, assumptions, and applicability domain are explicit; promotion follows the project's risk-based evidence policy; a second model/prompt alone is not independent confirmation; contradictory and inconclusive evidence remains visible. Source: PhysicsIntern methodology (robust evidence), OpenResearch evidence contract; independence semantics added in rev.3.
- **US-032 (Should)** · `Partial` · Computational Scientist · "As a computational scientist, I want an automatic numerical cross-check of symbolic results, so that sign/coefficient errors are caught." Acceptance criteria: for derivations with numerical specializations, a check runs at random/edge points; a discrepancy is flagged. Source: gap (no one); the PhysicsIntern discipline.
- **US-033 (Should)** · `Partial` · Researcher · "As a researcher, I want a hypothesis tree with statuses (Working/Established/Refuted/Dead End), so that refuted items are not re-checked and the frontier is visible." Acceptance criteria: statuses change only with sources cited; Dead Ends are kept forever. Source: gap (no one; OpenResearch — experiments only), PhysicsIntern research_log.

## E4. Computational experiments

- **US-040 (Must)** · `Partial` · Computational Scientist · "As a computational scientist, I want to describe an experiment as code+config and run it on any backend (local, SSH, Slurm, K8s, Modal/cloud GPU) with a single command, so that scripts are not rewritten for every platform." Acceptance criteria: the experiment description is separate from the backend; a minimum set of backends: local, SSH, Slurm; a default timeout. Source: OpenResearch (10 backends), Claude Science (SSH/Slurm/Modal).
- **US-041 (Must)** · `Partial` · Computational Scientist · "As a computational scientist, I want an experiment tree (baseline → children, each child changes one thing), so that the hypothesis space is explored systematically." Acceptance criteria: children inherit code+command; the tree is visible in the UI; the winner is promoted; branches are frozen once they produce an answer. Source: OpenResearch experiment tree.
- **US-042 (Must)** · `Implemented` · Computational Scientist · "As a computational scientist, I want every run to be an immutable snapshot (exact commit, SHA-256 of artifacts, idempotent launch), so that reproducibility is a property of the system rather than a habit." Acceptance criteria: re-running the same run-id does not create a duplicate; artifacts are protected from overwriting. Source: OpenResearch. Edit a tracked solver and select an untracked input. Start a run, edit both again and restore the run elsewhere. The recorded input and solver hashes match the bytes used at launch (FR-EXE-04).
- **US-043 (Must)** · `Implemented` · Computational Scientist · "As a computational scientist, I want a live run monitor (logs, metrics, phases) with resume after a disconnect, so that long computations are not lost." Acceptance criteria: append-only logs; fold checkpoints; "never terminal on a timer"; resumption after process death. Source: OpenResearch.
- **US-044 (Should)** · `Planned` · Computational Scientist · "As a computational scientist, I want an auto-loop after each run (repair/refill/promote/stop) with stopping rules, so that the routine proceeds without me." Acceptance criteria: per-run rules; a watcher comments with a cheap model; a run is stopped by rule. Source: OpenResearch auto-research loop.
- **US-045 (Should)** · `Planned` · Computational Scientist · "As a computational scientist, I want parameter sweeps/grids as a first-class operation, so that I do not write the plumbing by hand." Acceptance criteria: a declarative sweep → a tree of runs; results aggregated into a table. Source: OpenResearch (ML practice), partially Orca (workers).
- **US-046 (Could)** · `Planned` · Admin · "As an admin, I want a managed compute pool for the group (queue, quotas, priorities), so that the Slurm/GPU budget is divided fairly." Acceptance criteria: per-person/project quotas; a spend report. Source: OpenResearch managed compute, Claude Science usage analytics.
- **US-047 (Should)** · `Partial` · Computational Scientist · "As a computational scientist, I want cost/limit tracking across models and computations, so that I do not blow the grant budget." Acceptance criteria: a spend dashboard per project/run. Source: OpenChamber usage, Orca accounts.
- **US-048 (Should, rev.4)** · `Partial` · Computational Scientist · I want to compare a solver or algorithm against a baseline and audit a reported speedup. Acceptance requires a pinned build and identical test inputs, warm-up and raw repeated timings, units and a correctness comparison. A faster candidate returning the wrong result fails the comparison. Record hardware or input differences (FR-EXE-12).
- **US-049 (Must, rev.5)** · `Planned` · Computational Scientist · I want to run the same numerical problem on one CPU core, several CPU cores and a GPU and inspect where the work ran. On a suitable host run the same reference input with one thread, four OpenMP threads on four allocated cores, and a GPU implementation. Show observed worker/device use and compare all outputs with the reference under the declared tolerance. Repeat the GPU request on a CPU-only host and cancel an active run to verify the resource and job states (FR-EXE-13). Evidence comes from fixture instrumentation. Record CPU-only CI and real-device release results separately. The resource test may pass at any measured speedup.

## E5. Experimental data

- **US-050 (Must)** · `Implemented` · Computational Scientist · "As a computational scientist, I want to register external experimental datasets (measurements, scans, instrument logs) in the project catalog with a description, provenance, and license, so that every dataset has a 'passport'." Acceptance criteria: a dataset card (source, method, units, version, checksum); a browsable catalog; the data itself stays local. Source: gap (no one in full); Claude Science (datasets in sessions) partially.
- **US-051 (Must)** · `Implemented` · Computational Scientist · "As a computational scientist, I want data versioning and lineage (which run produced/consumed which data), so that recomputation is targeted rather than 'everything from scratch'." Acceptance criteria: a data↔run↔artifact lineage graph; a dataset fingerprint in the run provenance. Source: gap; OpenResearch (run snapshots) — half of the solution.
- **US-052 (Must)** · `Partial` · Computational Scientist · "As a computational scientist, I want support for standard physics/math data formats (HDF5/FITS/CSV/ROOT/npz, tabular instrument formats) with schema validation, so that data integration is not agent freelancing." Acceptance criteria: read/write via standard libraries; schema validation at import; errors are structured. Source: gap; Claude Science (scientific formats in life sci) as a pattern.
- **US-053 (Should)** · `Partial` · Reviewer · "As a reviewer, I want the data preprocessing pipeline as versioned code (no manual file edits), so that processing is reproducible." Acceptance criteria: every data transformation is a script+config in the repo; no 'manual' changes exist. Source: user practice (EVIDENCE/), OpenResearch (artifact folders).
- **US-054 (Could)** · `Partial` · Research Group · "As a research group, we want to publish a dataset (archive + card + DOI-compatible export), so that co-authors and reviewers receive the data in a standard way." Acceptance criteria: zip+manifest export; publication is optional, via an explicit action. Source: OpenResearch (explicit publication, .orx sharing).

## E6. Experiment theory and mathematical statistics

- **US-060 (Must)** · `Planned` · Computational Scientist · "As a computational scientist, I want an experiment design (DoE) module: factorial designs, Latin squares, power/sample-size analysis, so that a series of runs/measurements is statistically meaningful." Acceptance criteria: design choice → a plan among the artifacts; power computation for a given effect; the plan is linked to the experiment tree. Source: gap (no one); an explicit user requirement.
- **US-061 (Must)** · `Implemented` · Computational Scientist · "As a computational scientist, I want a units and uncertainties block (SI, automatic unit transformation, error propagation), so that errors/units are never silently undermined." Acceptance criteria: quantities carry units and uncertainty; a dimensionality violation is an error; propagation is included in the report. Source: gap (no one); an explicit user requirement.
- **US-062 (Must)** · `Partial` · Computational Scientist · "As a computational scientist, I want a mathematical statistics library (hypothesis tests, confidence intervals, regressions, Bayesian methods, multiple-comparison correction), so that test choice and its interpretation follow rules rather than taste." Acceptance criteria: standardized wrappers with a report (statistic, p/CI, assumptions, effect size); a warning about violated assumptions. Source: gap (no one; Claude Science generic); an explicit user requirement.
- **US-063 (Should)** · `Planned` · Reviewer · "As a reviewer, I want automatic checking of the statistical claims in the text (which test, why, assumptions, corrections), so that the statistics in the manuscript survive review." Acceptance criteria: claim↔test consistency checking; flags for multiple comparisons/pseudoreplication. Source: gap; the Claude Science reviewer (advisory) as a pattern.
- **US-064 (Should)** · `Partial` · Computational Scientist · "As a computational scientist, I want measurement error models (calibrations, systematics, binning), so that error theory is present in the analysis explicitly." Acceptance criteria: systematics declared in the data config; inclusion in the final errors. Source: gap; experiment theory — an explicit user requirement.
- **US-065 (Should, rev.2)** · `Planned` · Computational Scientist · "As a computational scientist, I want help interpreting the results of statistical analysis (what the effect size means, the test's limitations), so that conclusions are not a mechanical sweep over p-values." Acceptance criteria: interpretation is tied to the standardized test report; warnings about typical mistakes (multiple comparisons, pseudoreplication). Source: external report (user story); an extension of US-062.

## E7. Verification and reliability

- **US-070 (Must)** · `Implemented` · Reviewer · "As a reviewer, I want built-in adversarial review of artifacts (derivation/computation/text) with a fresh context and no access to the author's private rationale, so that the check is independent." Acceptance criteria: the review agent receives the claim/artifact and evidence, not hidden chain-of-thought; verdicts are dispositioned explicitly (accepted/dismissed/deferred with a reason). Source: the PhysicsIntern /review methodology; the Claude Science reviewer (advisory); T3 `ask()` approvals.
- **US-071 (Must)** · `Implemented` · Reviewer · "As a reviewer, I want independent cross-checks of key claims (another method/implementation/dataset/formal proof/tool), so that confirmation strength is explicit." Acceptance criteria: a second route and shared dependencies are recorded; another agent/model alone is marked corroboration rather than independent confirmation; agreement/disagreement is reported. Source: user practice (EVIDENCE/ — independent GAP/Python checks), PhysicsIntern; revised in rev.3.
- **US-072 (Should)** · `Implemented` · Researcher · "As a researcher, I want every derived quantitative result in a report/manuscript to be traceable to a run/artifact or cited external source, so that result integrity is verified automatically." Acceptance criteria: a result linter resolves value↔evidence; declared constants/examples and section numbering are exempt; placeholder metrics are blocked. Source: OpenResearch orx-paper integrity rule; scope clarified in rev.3.
- **US-073 (Should)** · `Partial` · Researcher · "As a researcher, I want guard rules on runs (divergence criteria, NaN detectors, budget limits), so that the autopilot does not burn resources in vain." Acceptance criteria: per-run/project rules; auto-stop and a flag. Source: OpenResearch per-run rules.
- **US-074 (Could)** · `Partial` · Research Group · "As a research group, we want scientific evals of the environment (regression tests on reference problems: integrals, ODEs, stats packages), so that model/toolchain updates do not degrade quality." Acceptance criteria: a set of reference problems; a before/after comparison. Source: Claude Science (ProtocolQA, BixBench) as a pattern.
- **US-075 (Should, rev.3)** · `Partial` · Computational Scientist · "As a computational scientist, I want numerical verification and validation as a guided workflow, so that a converged or agreeing agent answer is not mistaken for physical correctness." Acceptance criteria: analytical/manufactured-solution checks, mesh/time-step/iterative convergence, invariants, sensitivity/UQ, and validation against reference/experimental data where applicable; verification and validation are reported separately with applicability limits. Source: gap; established computational-science V&V methodology, added independently in rev.3.

## E8. Reproducibility and provenance

- **US-080 (Must)** · `Implemented` · Reviewer · "As a reviewer, I want a provenance card for every artifact (code, environment, data, parameters, message history), so that the question 'where did this number come from' is answered in seconds." Acceptance criteria: the card opens from the artifact; export into the report. Source: Claude Science provenance records; OpenResearch SHA-256 snapshots.
- **US-081 (Must)** · `Partial` · Computational Scientist · "As a computational scientist, I want every agent reply containing numbers/files to carry tag-links to files and runs, so that replies are evidence-grounded by construction." Acceptance criteria: the reply contract is checked by the system; an untagged claim is marked as inference. Source: OpenResearch evidence contract.
- **US-082 (Should)** · `Partial` · Admin · "As an admin, I want compute environments (Python/R/package versions, images) captured automatically, so that reproduction does not depend on 'that one machine'." Acceptance criteria: an env manifest attached to the run; environment recreation from the manifest. Source: OpenResearch (snapshots), Claude Science (environment in provenance).
- **US-083 (Should)** · `Implemented` · Researcher · "As a researcher, I want full project export (artifacts, chats, provenance) in an open format, so that the work outlives the platform's shutdown." Acceptance criteria: export without losing comments/history; verified for restoration. Source: the Prism anti-lesson (export lost data; the product was shut down after 339 days).
- **US-084 (Must, rev.3)** · `Implemented` · Researcher · "As a researcher, I want all research objects and their relationships to live in one open research graph independent of any harness, so that switching agents does not fragment the investigation." Acceptance criteria: stable IDs and versioned schemas for claims/evidence/data/runs/artifacts/citations/reviews/publications; typed supports/contradicts/derivedFrom relations; export and migration work without the original harness; the graph is navigable in the UI. Source: independent architectural addition in rev.3.
- **US-085 (Should, rev.3)** · `Implemented` · Reviewer · "As a reviewer, I want the project's claimed reproducibility level to be precise, so that stochastic or GPU non-determinism is not hidden behind a seed." Acceptance criteria: bitwise, tolerance-based numerical, or statistical reproducibility is declared per result; tolerances and known non-determinism are recorded; rerun comparison uses the declared criterion. Source: independent reproducibility addition in rev.3.
- **US-086 (Should, rev.4)** · `Planned` · Computational Scientist · I want a Jupyter notebook produced in Python, Julia or R to open and rerun with its intended kernel. For each language, import a fixture with stored output, preserve it on export and link the fresh result to its cell and environment. Withhold the kernel and verify that inspection still works. A cell depending on an out-of-order definition must fail on a clean run (FR-EXE-10). Repeat one cell after editing an upstream cell without rerunning it. Inspect both execution IDs, the executed source versions, kernel epoch and actual predecessor order. Preserve unknown provenance where the history is incomplete.
- **US-087 (Should, rev.4)** · `Planned` · Researcher · I want to bring my native Engee, Pluto, Quarto and R Markdown documents into the project. Import one genuine sample per format, inspect the supported content, export the exact original and see which features are readable, editable or executable. A vendor-only function in `.ngscript` is identified as requiring its runtime. Unsupported conversion features are listed before saving a separate copy (FR-EXE-11).
- **US-088 (Should, rev.4)** · `Implemented` · Reviewer · I want to know which conclusions in a manuscript were affected by a changed input. Change a model parameter, see its dependent figure and claim flagged, inspect the before/after values, units and numerical check, and accept the revised result. The independent branch stays current and the old published revision still resolves to its original run (FR-PRV-08, FR-UIX-04). A checked rerun is displayed as pending alongside the previously published, stale revision until the reviewer accepts it. A concurrent change of target or binding produces a conflict.

## E9. Publication and communication

- **US-090 (Must)** · `Implemented` · Computational Scientist · "As a computational scientist, I want a LaTeX pipeline with derived results resolved from runs/artifacts and a bibliography from the library, so that manuscript assembly is part of the environment." Acceptance criteria: compilation (tectonic/latexmk) in the environment; every derived quantitative result resolves to evidence; external constants/results carry citations; journal templates. Source: OpenResearch paper skill, Prism, Claude Science (LaTeX previews); numeric scope clarified in rev.3.
- **US-091 (Should)** · `Partial` · Research Group · "As a research group, we want collaborative manuscript editing with comments and AI edits via Keep/Undo, so that co-authors work in a single document." Acceptance criteria: co-editing; every AI contribution is reviewed; comments are preserved in export (the Prism anti-lesson). Source: Prism (the sole carrier), T3 guest links.
- **US-092 (Should)** · `Partial` · Computational Scientist · "As a computational scientist, I want figure generation as code (script+data→figure) with styles and TikZ export, so that every figure is reproducible." Acceptance criteria: figure=artifact with code and data; restyling without manual edits. Source: OpenResearch figures skill, Claude Science annotations.
- **US-093 (Could)** · `Planned` · Research Group · "As a research group, we want the response to journal reviewers as a structured artifact (point-by-point, traced to the changes), so that the revision is not chaos." Acceptance criteria: a response table with links to commits/artifacts. Source: gap; user practice (paper-reviews/).
- **US-094 (Could)** · `Planned` · Computational Scientist · "As a computational scientist, I want presentations/posters generated from the same artifacts, so that nothing has to be redrawn by hand." Acceptance criteria: export of figures/tables into slides. Source: Claude Science office suites; scientific slide skills.
- **US-095 (Should, rev.2)** · `Partial` · Computational Scientist · "As a computational scientist, I want help structuring a paper: an IMRaD outline (Introduction, Methods, Results, Discussion), an abstract, key takeaways, so that the manuscript starts from a skeleton rather than a blank page." Acceptance criteria: the IMRaD outline is an artifact; the abstract/takeaways are generated from the project's Established results. Source: external report (user story).

## E10. Agent core and orchestration

- **US-100 (Must)** · `Implemented` · Computational Scientist · "As a computational scientist, I want sub-agents with briefs and permissions no wider than the parent's, so that task decomposition is safe." Acceptance criteria: delegation creates an isolated context; permissions are inherited with restriction. Source: OpenResearch delegate, T3 delegate_task, Orca coordinator→worker.
- **US-101 (Must)** · `Partial` · Computational Scientist · "As a computational scientist, I want parallel sessions in isolated worktrees/machines, so that agents do not conflict." Acceptance criteria: session→worktree; merge on completion. Source: all developer ADEs, OpenResearch.
- **US-102 (Should)** · `Planned` · Researcher · "As a researcher, I want Multi-run of one task across N models with best-of selection or merging (Fusion), so that model 'schools' can be compared on our problem." Acceptance criteria: N parallel runs; diffs side by side; merging of the strongest parts. Source: OpenChamber Multi-run+Fusion.
- **US-103 (Should)** · `Planned` · Computational Scientist · "As a computational scientist, I want role agents (writer, computational scientist, statistician, reviewer) as configurable personas with memory, so that the agent team mirrors the structure of a research group." Acceptance criteria: role=config (system prompt, skills, permissions, memory); memory is edited by the user. Source: Orca Bots (SOUL/MEMORY.md), Claude Science specialist agents, PhysicsIntern roles.
- **US-104 (Should)** · `Partial` · Computational Scientist · "As a computational scientist, I want mid-thread model switching and context transfer between providers, so that a model/limit change does not force starting the conversation over." Acceptance criteria: mid-thread switch; handoff with a context budget; "no silent fallback". Source: T3 portable handoffs, OpenResearch pinning.
- **US-105 (Must)** · `Implemented` · Researcher · I want to open my preferred harness directly from a new ADEPT workspace. The initial catalog includes Claude Code, Codex, OpenCode, Cursor, Google Antigravity, Kimi Code, MiniMax Code, ZCode, DeepSeek Harness and Qoder. Test each shipped integration in the UI and CLI with its installed prerequisites: select it by name, authenticate if needed, stream a turn and inspect the outcome. Record the CLI/bridge versions and supported controls. Also register an unlisted ACP-compatible agent from a user profile. Show effective permissions and any missing prerequisite before the first turn. Pin the selected model and provider (FR-AGT-03, FR-AGT-07).
- **US-106 (Should)** · `Planned` · Research Group · "As a research group, we want durable workflows (agent-chain scripts with schedules, webhooks, and human approvals), so that routine cycles (data→recompute→report) run on a regular basis." Acceptance criteria: a workflow survives a restart; approval steps block until a human acts. Source: T3 Workflows, Orca triggers, OpenChamber scheduler.
- **US-107 (Must, rev.3)** · `Implemented` · Computational Scientist · "As a computational scientist, I want every harness adapter to expose and prove its capabilities, so that 'supported' means known behavior rather than merely launching a CLI." Acceptance criteria: a versioned adapter contract; public conformance tests for streaming/tools/approvals/steering/cancel/resume/usage/sub-agents; capability differences appear before launch and in provenance; tier-1 status requires passing tests. Source: independent multi-harness addition in rev.3.
- **US-108 (Must, rev.3)** · `Implemented` · Researcher · "As a researcher, I want one durable task timeline and reliable stop/pause/resume across agents and compute, so that control does not depend on a vendor's UI or reconnect behavior." Acceptance criteria: normalized plus raw events; deterministic reconnect/retry; cancellation reaches child agents/processes/scheduler jobs; actual blocked/failed states are shown; native terminal inspection remains available. Source: independent control-plane addition in rev.3.
- **US-109 (Should, rev.3)** · `Planned` · Computational Scientist · "As a computational scientist, I want handoff between harnesses to carry structured research state and evidence, not just a compressed transcript, so that the next agent can continue safely." Acceptance criteria: handoff includes graph IDs, objective, decisions, open questions, evidence, permissions, budgets, and environment references; recipient confirms supported and omitted fields. Source: extends T3 portable handoffs/OpenResearch briefs in rev.3.

## E11. Extensibility and integrations

- **US-110 (Must)** · `Implemented` · Computational Scientist · "As a computational scientist, I want to connect tools and data via MCP, so that the environment can be extended without forking the code." Acceptance criteria: per-project MCP config; servers visible to agents. Source: all except Prism.
- **US-111 (Must)** · `Planned` · Computational Scientist · "As a computational scientist, I want skill packages (methods, templates, analysis scripts) with inheritance across projects, so that the group's methodology gets reused." Acceptance criteria: skill=folder of instructions+scripts; a project can inherit the group library. Source: Claude Science Agent Skills, OpenResearch skills, PhysicsIntern skills.
- **US-112 (Should)** · `Planned` · Admin · "As an admin, I want an integration catalog (databases, git hosts, trackers, data platforms) with one-click enablement at the organization level, so that connectors do not have to be assembled by hand." Acceptance criteria: a catalog with per-org enable/disable. Source: OpenChamber (160+), Claude Science (enabled by default + org-level disable).
- **US-113 (Should)** · `Implemented` · Computational Scientist · "As a computational scientist, I want a CLI/SDK for the environment itself, so that agents and scripts can drive the environment itself (worktrees, runs, triggers), making it 'agent-programmable'." Acceptance criteria: full CLI parity with the UI. Source: Orca CLI, T3 CLI, OpenResearch orx.
- **US-114 (Could)** · `Planned` · Research Group · "As a research group, we want an open marketplace of skills/plugins for scientific methods, so that wheels are not reinvented." Acceptance criteria: a community catalog; package review/signing. Source: Orca plugins, OpenChamber gallery.
- **US-115 (Could, rev.2)** · `Planned` · Computational Scientist · "As a computational scientist, I want engineering support for computational code inside the environment: syntax highlighting for Python/R/**Julia** and a built-in debugger (breakpoints, stepping), so that the analysis can be fixed without going out to a third-party IDE." Acceptance criteria: highlighting for scientific languages; a debugger for Python in the sandbox. Source: external report (user story "an IDE with debugging support").
- **US-116 (Should, rev.3)** · `Planned` · Research Group · "As a research group, we want discipline-specific capabilities delivered as versioned domain packs on a neutral core, so that mathematics, physics, engineering, and computer science evolve without separate forks." Acceptance criteria: a pack declares schemas/tools/connectors/templates/evals and compatibility; disabling it leaves core projects portable; initial packs cover the four target families; proprietary scientific software is an optional adapter, never a core dependency. Source: independent scope/architecture addition in rev.3.

## E12. Security, privacy, governance

- **US-120 (Must)** · `Implemented` · Researcher · "As a researcher, I want granular session permission modes (from supervised to full) and explicit approvals of dangerous actions, so that the autopilot can be trusted in measured doses." Acceptance criteria: 4 modes like T3's; the default is NOT full access (the T3/Orca anti-lesson); approvals are revoked on disconnect. Source: T3 permission modes; OpenResearch "held request never allows by accident".
- **US-121 (Must)** · `Implemented` · Researcher · "As a researcher, I want raw data and code to stay within my infrastructure by default, so that what gets published is results, not raw data." Acceptance criteria: local-first; outward only via explicit actions; ZDR/privacy mode with cloud models (the Prism anti-lesson). Source: Claude Science, OpenResearch, OpenChamber.
- **US-122 (Should)** · `Implemented` · Reviewer · "As a reviewer, I want append-only logs of agent actions and audit export, so that incidents can be investigated and reproducibility materials prepared." Acceptance criteria: a log that cannot be overwritten; JSON/CSV export. Source: OpenResearch append-only logs; the T3 anti-lesson (no audit export).
- **US-123 (Should)** · `Planned` · Admin · "As an admin, I want opt-in (not opt-out) telemetry and a transparent policy, so that GDPR/internal policies are complied with." Acceptance criteria: off by default; what is collected is documented. Source: the OpenResearch (opt-out on) and T3 (GDPR dispute) anti-lessons.
- **US-124 (Could)** · `Planned` · Admin · "As an admin, I want SSO/SCIM and scientific quality evals for organizations, so that deployment complies with IT norms." Acceptance criteria: SSO/SCIM; periodic evals with a report. Source: Claude Science (SSO/SCIM, Compliance API, evals).
- **US-125 (Should, rev.2)** · `Partial` · Researcher · "As a researcher, I want to manage accounts and API keys of all agent providers in one place (multi-account without logout), so that a single provider's limits can be worked around without switching dances." Acceptance criteria: several accounts per provider; limit tracking with reset dates; fallback follows user rules, not a 'silent' one. Source: Orca (multi-account switching), external report (user story).
- **US-126 (Must, rev.3)** · `Implemented` · Researcher · "As a researcher, I want agent and tool code to run in a real least-privilege sandbox, so that a worktree is never mistaken for a security boundary." Acceptance criteria: default-deny filesystem/network/resource policy; explicit grants and secret scopes; child-process cancellation; equivalent declared controls for remote/HPC execution; escape tests are release-blocking. Source: independent security addition in rev.3.
- **US-127 (Should, rev.3)** · `Implemented` · Researcher · "As a researcher, I want papers, web pages, tool outputs, extensions, and handoffs treated as untrusted inputs, so that research content cannot silently take control of the agent or exfiltrate data." Acceptance criteria: content/instruction separation; injection and egress warnings; redaction and provider-egress preview; permission manifests and integrity checks for adapters/skills/plugins; exfiltration tests. Source: independent threat-model addition in rev.3.

## E13. Localization and accessibility (rev.3)

- **US-130 (Must, rev.3)** · `Implemented` · Researcher · "As a researcher, I want the UI, agent answers, manuscripts, and notifications to have independently selectable languages, so that I can work in one language and publish in another." Acceptance criteria: no hard-coded UI strings; versioned message catalogs and scientific glossary; locale-aware display with canonical stored values; Unicode/CJK and pseudolocalization tests; changing UI language never rewrites formulas/code/data or existing artifact language. Source: user requirement and independent i18n addition in rev.3.
- **US-131 (Should, rev.3)** · `Partial` · Research Group · "As an international research group, we want broad language coverage without waiting for core releases, so that new community translations are installable as data-only packs." Acceptance criteria: EN/RU/zh-CN targeted for the first public release; ES/DE/FR/JA/KO/pt-BR next; pack completeness/fallback is visible; packs cover onboarding/help/errors/templates as well as menus; terminology review and versioning are supported. Source: explicit expansion beyond the original EN+RU minimum.
- **US-132 (Should, rev.3)** · `Implemented` · Researcher · "As a researcher, I want keyboard-first and accessible primary workflows, so that mission control remains efficient and usable by people with different access needs." Acceptance criteria: full keyboard path/command palette, focus and screen-reader semantics, scalable text, reduced motion, non-color-only statuses; WCAG 2.2 AA target for primary workflows. Source: independent UX addition in rev.3.

## E14. Cross-harness quality and release acceptance (rev.3)

- **US-140 (Must, rev.3)** · `Implemented` · Research Group · "As a research group, we want each release to prove the same golden scientific workflows across supported harnesses, so that compatibility and scientific integrity are measurable." Acceptance criteria: public test projects cover derivation, experiment/data, citation, verification, interruption/cancel/resume, and export/restore; a capability matrix records degraded behavior; all derived results/citations in golden artifacts resolve to evidence; critical security failures block release. Source: independent release-gate addition in rev.3.

---

## Summary

| Priority | Count | Implemented | Partial | Planned | Epics |
|---|---|---|---|---|---|
| **Must** | 37 | 26 | 8 | 3 | agent/harness control plane, experiments, canonical research graph, data, DoE/units/statistics, CAS, verification, provenance, literature, publications, sandboxing, i18n architecture, release gates |
| **Should** | 43 | 9 | 17 | 17 | goals, multi-run/Fusion, role agents, workflows, co-editing, audit/evals, numerical V&V, reproducibility classes, notebooks, domain packs, localization coverage, accessibility |
| **Could** | 10 | 0 | 2 | 8 | compute pool, DOI export, skills marketplace, SSO, posters, PRISMA reviews, debugging/Julia |
| **Total** | **90** | **35** | **27** | **28** | **15 epics (E0–E14)** |
| **Won't** | — | — | — | — | laboratory equipment control, built-in life-sciences/clinical specialization, fully autonomous "AI scientist" without HITL, proprietary lock-in, general-purpose IDE replacement (see TS §3) |

**90 stories in 15 epics (E0–E14).**

---

## License

MIT
