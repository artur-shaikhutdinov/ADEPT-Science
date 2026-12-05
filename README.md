# ADEPT-Science

**ADEPT Science** — a multi-harness **A**gent **D**evelopment **E**nvironment for the **P**hysical and **T**echnical Sciences. The scope includes physics, engineering, computer science and mathematics.

## Current prototype

The local research prototype is the basis for the first public release, v0.0.1.
The desktop and CLI share a local service. The project journal establishes which
revisions exist. SHA-256 objects preserve their scientific inputs and outputs.
SQLite indexes can be reconstructed by replay. An accepted publication and a
fresh candidate awaiting review are separate records.

Use Node 24.12 or later in the 24.x series. Run `pnpm test` to exercise the contracts.
The notebook fixture records execution identities, kernel epochs and executed
predecessors. Editing a cell does not retroactively change the provenance of
its outputs. Missing execution history is displayed as unknown.

### Persistence and crash recovery

A SQLite exclusive transaction on a dedicated lock file provides an OS-released
single-writer lease. The journal and SHA-256 objects carry the project history.
The query index is disposable. Input, source and environment objects precede
the attempt intent. The result manifest and its bytes precede the durable
`ResultCommitted` event. After that event, retrying the same request recovers
the same result. A different payload with the same request ID is a conflict.

`node --test test/storage.test.ts` terminates a separate Node process at intent,
object installation, event publication, index update and pre-acknowledgement.
It checks a competing writer, removes the index, restores a portable archive,
compares evidence and rejects missing objects. These are process-death tests.
Power-loss durability on Windows requires separate filesystem qualification.

`node --test test/transport.test.ts` sends the real demo request over local
IPC and terminates the service at each of the five boundaries. After a lost
reply, the client reconnects. An interrupted attempt stays identifiable and
retrying a committed result preserves its original artifact digest.

### Review a result from desktop and CLI

In the oscillator project, event 10 shows R1 published and stale and R2
verified and pending. In **Results**, choose **Accept result** or **Reject
result** on R2. A decision records the local OS account, candidate, event ID
and sequence. Rejections can include a reason. A competing decision returns
`REVIEW_CONFLICT` with the current binding and the winning decision.

From a fresh checkout, use Node 24.12+ (24.x), pnpm as pinned in
`package.json`, and Python with the scientific dependencies. Run:

```sh
pnpm install --frozen-lockfile
node node_modules/electron/install.js
python -m pip install -r science/requirements.txt
pnpm test
pnpm test:review
```

The last command opens isolated Electron windows and runs a separate CLI.
On a headless Linux host use `xvfb-run -a pnpm test:review`. The eight cases
write their observed outcomes and checkout SHA to `release/v01-decisions.json`.
The pull request workflow runs them on Windows, Linux and macOS.
[Cross-platform review checks](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/v01.yml)

For manual review, run the demo below, then copy the exact `target` digest
from `inspect`. For the commands below, replace `TARGET_FROM_INSPECT` with that
digest. The prior accepted candidate is R1.

```sh
node src/cli.ts inspect .p0/original
node src/cli.ts reject .p0/original R2 TARGET_FROM_INSPECT R1 my-review "Check calibration"
node src/cli.ts receipt .p0/original my-review
node src/cli.ts subscribe .p0/original 10
```

Use `accept` with the same positional arguments through the request ID for
acceptance. For a project-scoped client use `review PROJECT JSON`. The JSON
object carries `projectId`, `requestId`, `bindingId` (`oscillator.period`),
`candidate`, `decision` (`Accepted` or `Rejected`), `expectedTarget`,
`expectedAccepted` (a candidate ID or JSON null), and an optional rejection
`reason`. `receipt PROJECT ID [PROJECT_ID]` returns the original receipt or
JSON null. `subscribe PROJECT AFTER [PROJECT_ID]` returns up to 256 events
after the cursor and the journal head. Continue with the last returned sequence.
CLI failures emit versioned JSON on stderr and exit with a nonzero status.

Repeat the identical command after a lost reply to receive the original
receipt. Changing its payload under the same ID gives `REQUEST_ID_REUSED`.
The desktop saves the command in its profile before sending it. On reconnect
it looks up the receipt. If it is absent, **Retry original decision** sends
the saved command with its original preconditions. Reopening an older P0
project preserves its events and displays an unknown author for legacy decisions.

### Run sandboxed scientific scripts (V-02)

Core modules live under `packages/contracts`, `packages/domain`, `packages/storage`
(with incremental SQLite projection), and `packages/execution` (frozen dirty/untracked
input snapshots, OS sandbox drivers for Linux `bwrap`, macOS `sandbox-exec`, and
Windows Win32 Job Object / AppContainer, plus process-tree supervision and
reconciliation).

```sh
node src/cli.ts sandbox-probe .p0/v02-demo
node src/cli.ts run .p0/v02-demo '{"attemptId":"a1","requestId":"r1","entrypointPath":"solver.py","inputPaths":["case.json"]}'
node src/cli.ts run-status .p0/v02-demo a1
node src/cli.ts run-logs .p0/v02-demo a1 stdout 0 65536
node src/cli.ts run-cancel .p0/v02-demo a1
node src/cli.ts verify .p0/v02-demo
pnpm test:v02
```

`pnpm test:v02` exercises dirty source and untracked input freezing, post-launch
mutations, process-tree cancellation, uncertain attempt reconciliation (`unknown` /
`ATTEMPT_UNCERTAIN`), and portable export/restore, writing `release/v02-sandbox.json`.
[Cross-platform sandbox checks](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/v02.yml)

### Host control plane and multi-harness catalog (V-03)

`apps/server` runs a single user-level Host Control Plane daemon (`$ADEPT_HOME/host/`)
serving multiplexed `v1` RPC and server-push subscriptions over both local NDJSON IPC
and loopback WebSocket (`ws://127.0.0.1:<port>/rpc`). Each open project keeps its own
exclusive `.adept/writer.sqlite` lease. `packages/harness` ships ready profiles for all
ten built-in harnesses in FR-AGT-03 (`claude-code`, `codex`, `opencode`, `cursor`,
`antigravity`, `kimi`, `minimax`, `zcode`, `deepseek`, `qoder`) plus custom ACP profile
registration, safe default `supervised` permissions, approval revocation on disconnect
or cancel, model pinning, and secret-scrubbed raw wire inspection.

```sh
node src/cli.ts host-info
node src/cli.ts host-open .p0/project-a
node src/cli.ts host-inbox
node src/cli.ts harness-list
node src/cli.ts harness-probe
node scripts/probe-catalog.ts --live --only kimi,minimax,deepseek,codex,antigravity
pnpm test:v03
```

`pnpm test:v03` runs the cross-platform `packages/harness-conformance` matrix, multi-project
WebSocket/IPC push subscriptions, and approval revocation checks, writing
`release/v03-harness-matrix.json`.
[Cross-platform harness checks](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/v03.yml)

### Reproduce the scientific trace

Install the scientific libraries with `python -m pip install -r science/requirements.txt`.
Set `ADEPT_PYTHON` to the environment's Python executable if needed.
From the repository root run:

```sh
node src/cli.ts demo .p0/original
node src/cli.ts evidence .p0/original R2
node src/cli.ts export .p0/original .p0/portable.json
node src/cli.ts restore .p0/restored .p0/portable.json
node src/cli.ts inspect .p0/restored
```

The original oscillator has mass 1 kg, stiffness 4 N/m, displacement 0.1 m and
zero initial velocity. SymPy checks the equation and SciPy independently integrates
the ODE over two periods on 801 points. The distance tolerance is 10⁻⁵ m.
The restored timeline contains R1 (published, now stale, period π s), the seeded
millimetre conversion error (failed trajectory check), and R2 (9 N/m, period
2π/3 s, pending acceptance). Evidence links the SVG to the frozen worker, input,
environment and both numerical verdicts. Export and restore require new destinations.

### Harness probes

The probe supports Codex CLI through `codex app-server` and Kimi Code CLI
through `kimi acp`. It checks a streamed response, interrupts a turn and
declines a tool approval request in a disposable directory. The replay
fixtures retain protocol method names, normalized event kinds and counts.

To repeat with authenticated CLIs, run `node scripts/probe.ts codex .p0/codex.json`
and `node scripts/probe.ts kimi .p0/kimi.json`. A project-local npm installation
of `@moonshot-ai/kimi-code` under `.tools` is also supported. CI replays the
sanitized packets from both real sessions.

The v0.0.1 catalog covers Claude Code, Codex, OpenCode, Cursor, Google
Antigravity, Kimi Code, MiniMax Code, ZCode, DeepSeek Harness and Qoder.
Multicore CPU instrumentation and the physical GPU correctness gate are
scheduled for v0.0.2.

### Run the desktop

The CLI and Electron/React renderer connect to the same per-project service
through a named pipe on Windows or a Unix-domain socket. Closing the window
leaves the writer and its worker alive. Open the restored project by setting
`ADEPT_PROJECT` to its absolute path, running `pnpm install --frozen-lockfile`,
`node node_modules/electron/install.js`, `pnpm build`, then `pnpm desktop`.
In Results, select **Figure & evidence** on R2 to inspect the executed source,
inputs and verification. Use **Notebook trace** for the recorded kernel example.

### Test a packaged build

Install `psutil==7.2.2` in the benchmarking Python environment. Run
`pnpm package` and `pnpm bench` on the target OS. Linux CI uses Xvfb.
The benchmark starts the packaged executable, closes its window during a job,
reconnects using the bundled CLI, opens a second window, and checks that all
100,000 numbered records replay exactly. The service test separately checks
that cancellation terminates both worker and grandchild. Stop an idle service
with `node src/cli.ts shutdown PROJECT`. Benchmark reports include the build
SHA, host configuration, measured samples and budget misses.

### Comparing desktop shells

The Rust comparison host uses the OS WebView and the installed Node 24
runtime. Both shells load the same React bundle and use the same project
service and workload. After packaging Electron, run
`cargo build --release --locked --manifest-path comparison/Cargo.toml`, then
`node scripts/bench.mjs --webview` (under Xvfb on Linux). Linux builds require
the WebKitGTK 4.1 development package. The comparison host is built from
source.
[Wry platform requirements](https://docs.rs/wry/0.58.2/wry/)

# User Stories: Scientific ADE for engineering, computer, and physical-mathematical sciences

**Format:** epic → stories with an ID, a role, acceptance criteria (AC), a MoSCoW priority, and a source of inspiration (which product does this today). Boundaries: **lab equipment management is excluded**; computational experiment and experimental data management, experiment theory, and mathematical statistics are in the core.

**Roles:** **Researcher** (PI/author, sets tasks, checks results); **Computational Scientist** (grad student/postdoc/analyst: code, runs, data); **Reviewer** (co-author/expert/supervisor: verification of conclusions and manuscripts); **Admin** (IT support for the group/institution); **Research Group** (a team of 1–25 people).

---

## E0. Environment and onboarding

- **US-001 (Must)** · Researcher · "As a researcher, I want to install the ADE with a single command and start a session without cloud accounts, so that I can work locally from day one." Acceptance criteria: installation ≤10 min (desktop/CLI); first chat+terminal+files without external services; data never leaves the machine. Source: OpenResearch (local-first), OpenChamber.
- **US-002 (Must)** · Researcher · "As a researcher, I want the project to be a git repository holding all artifacts, so that the entire research history is versionable and portable." Acceptance criteria: project initialization creates a repo with an artifact convention; every meaningful step → a commit. Source: OpenResearch (project=repo), the PhysicsIntern pattern.
- **US-003 (Should)** · Admin · "As an admin, I want to manage environment policies (tool allowlists, network restrictions, custom relays) from a single policy file, so that I can roll the ADE out across an organization." Acceptance criteria: the policy file can be applied via Jamf/Intune-like tooling; restrictions are enforced on both client and server. Source: OpenChamber enterprise policy.json, T3 managed policy.
- **US-004 (Should)** · Researcher · "As a researcher, I want to keep working from a phone/another device (approvals, log reading, steering), so that I am not tied to the workstation during long runs." Acceptance criteria: secure device pairing; the mobile client shows sessions, logs, and approval queues. Source: OpenChamber (Private Relay), T3, Orca.

## E1. Problem statement and research plan

- **US-010 (Must)** · Researcher · "As a researcher, I want to turn a vague problem statement into a structured plan (questions, hypotheses, success criteria), so that the agent works against explicit goals rather than fantasies." Acceptance criteria: the plan artifact is versioned; the agent confirms its understanding of the plan before execution; plan changes are tracked. Source: Claude Science (plan review), PhysicsIntern research-plan.
- **US-011 (Must)** · Researcher · "As a researcher, I want the agent to propose a plan but not start execution without my confirmation, so that a human stays in the loop." Acceptance criteria: plan→approve→execute; rejecting a plan is cheap (a new revision). Source: all ADEs (Plan/Build), Prism Keep/Undo.
- **US-012 (Should)** · Researcher · "As a researcher, I want to set a 'goal line' (goal) with a verifiable criterion, so that the agent moves toward the result autonomously, turn by turn." Acceptance criteria: an independent checker evaluates the criterion every turn; done/blocked/continue statuses; token budgets. Source: OpenChamber Session Goals, T3 `/goal`.
- **US-013 (Should)** · Researcher · "As a researcher, I want to record milestones — results that change the research plan — so that the research log stays surveyable." Acceptance criteria: a milestone artifact with links to runs/evidence. Source: OpenResearch `orx milestone`.

## E2. Literature work

- **US-020 (Must)** · Computational Scientist · "As a computational scientist, I want to search arXiv/alphaXiv/OpenAlex (and ADS/INSPIRE) right from the session, so that I do not switch between windows." Acceptance criteria: search→list with metadata; the PDF opens in a preview; results are saved into the project library. Source: OpenResearch `orx discover`, Claude Science OpenAlex/arXiv, Prism.
- **US-021 (Must)** · Computational Scientist · "As a computational scientist, I want the agent to cite only sources it has actually read, with the specific location, so that hallucinated references are ruled out." Acceptance criteria: a 'read before relying on it' contract; a citation without a read is blocked/flagged. Source: OpenResearch citation contract; accounts for the 3–13% hallucination rate of Claude Science (width.ai).
- **US-022 (Should)** · Computational Scientist · "As a computational scientist, I want to maintain a project library (papers, notes, highlights) with BibTeX export, so that the bibliography assembles automatically." Acceptance criteria: .bib export without manual edits; Zotero sync (Should+). Source: OpenResearch library, Prism (Zotero).
- **US-023 (Should)** · Researcher · "As a researcher, I want the literature review to be a versionable artifact with claims traced back to sources, so that the review survives staff turnover." Acceptance criteria: every claim in the review carries a link to a source/page. Source: Claude Science reviewer, OpenResearch lit-review skill.
- **US-024 (Could)** · Computational Scientist · "As a computational scientist, I want to subscribe to new preprints on a topic, so that a digest arrives in the environment." Acceptance criteria: subscription on request; a digest with bookmarked quotes. Source: the alphaXiv ecosystem.
- **US-025 (Could, rev.2)** · Computational Scientist · "As a computational scientist, I want support for a systematic review protocol (PRISMA-like: inclusion criteria, screening, flow diagram), so that reviews withstand methodological criticism." Acceptance criteria: the protocol is an artifact; screening decisions are logged; the PRISMA flow is generated automatically. Source: gap — Claude Science does not explicitly support PRISMA (external cross-check).
- **US-026 (Should, rev.2)** · Computational Scientist · "As a computational scientist, I want smart collections of papers populated automatically by declarative criteria, so that the project library grows on its own." Acceptance criteria: the collection criteria are an artifact; every new hit comes with a justification of the match. Source: OpenResearch Smart Collections [U], external report.

## E3. Analytical derivations

- **US-030 (Must)** · Computational Scientist · "As a computational scientist, I want to carry out symbolic derivations in a CAS (SymPy/GAP/Maxima) as a first-class tool with identity verification, so that derivations are verified by the machine rather than by eye." Acceptance criteria: a CAS session with the listing saved; identity verification → an [OK/FAIL] report among the artifacts; CAS results are included in the provenance. Source: **no one** (gap); user practice (GAP/SymPy, EVIDENCE/).
- **US-031 (Must)** · Computational Scientist · "As a computational scientist, I want every step of a derivation to reference a verifiable basis (symbolic verification, numerical cross-check, literature), so that a claim never 'hardens' without proof." Acceptance criteria: evidence type, assumptions, and applicability domain are explicit; promotion follows the project's risk-based evidence policy; a second model/prompt alone is not independent confirmation; contradictory and inconclusive evidence remains visible. Source: PhysicsIntern methodology (robust evidence), OpenResearch evidence contract; independence semantics added in rev.3.
- **US-032 (Should)** · Computational Scientist · "As a computational scientist, I want an automatic numerical cross-check of symbolic results, so that sign/coefficient errors are caught." Acceptance criteria: for derivations with numerical specializations, a check runs at random/edge points; a discrepancy is flagged. Source: gap (no one); the PhysicsIntern discipline.
- **US-033 (Should)** · Researcher · "As a researcher, I want a hypothesis tree with statuses (Working/Established/Refuted/Dead End), so that refuted items are not re-checked and the frontier is visible." Acceptance criteria: statuses change only with sources cited; Dead Ends are kept forever. Source: gap (no one; OpenResearch — experiments only), PhysicsIntern research_log.

## E4. Computational experiments

- **US-040 (Must)** · Computational Scientist · "As a computational scientist, I want to describe an experiment as code+config and run it on any backend (local, SSH, Slurm, K8s, Modal/cloud GPU) with a single command, so that scripts are not rewritten for every platform." Acceptance criteria: the experiment description is separate from the backend; a minimum set of backends: local, SSH, Slurm; a default timeout. Source: OpenResearch (10 backends), Claude Science (SSH/Slurm/Modal).
- **US-041 (Must)** · Computational Scientist · "As a computational scientist, I want an experiment tree (baseline → children, each child changes one thing), so that the hypothesis space is explored systematically." Acceptance criteria: children inherit code+command; the tree is visible in the UI; the winner is promoted; branches are frozen once they produce an answer. Source: OpenResearch experiment tree.
- **US-042 (Must)** · Computational Scientist · "As a computational scientist, I want every run to be an immutable snapshot (exact commit, SHA-256 of artifacts, idempotent launch), so that reproducibility is a property of the system rather than a habit." Acceptance criteria: re-running the same run-id does not create a duplicate; artifacts are protected from overwriting. Source: OpenResearch. Edit a tracked solver and select an untracked input. Start a run, edit both again and restore the run elsewhere. The recorded input and solver hashes match the bytes used at launch (FR-EXE-04).
- **US-043 (Must)** · Computational Scientist · "As a computational scientist, I want a live run monitor (logs, metrics, phases) with resume after a disconnect, so that long computations are not lost." Acceptance criteria: append-only logs; fold checkpoints; "never terminal on a timer"; resumption after process death. Source: OpenResearch.
- **US-044 (Should)** · Computational Scientist · "As a computational scientist, I want an auto-loop after each run (repair/refill/promote/stop) with stopping rules, so that the routine proceeds without me." Acceptance criteria: per-run rules; a watcher comments with a cheap model; a run is stopped by rule. Source: OpenResearch auto-research loop.
- **US-045 (Should)** · Computational Scientist · "As a computational scientist, I want parameter sweeps/grids as a first-class operation, so that I do not write the plumbing by hand." Acceptance criteria: a declarative sweep → a tree of runs; results aggregated into a table. Source: OpenResearch (ML practice), partially Orca (workers).
- **US-046 (Could)** · Admin · "As an admin, I want a managed compute pool for the group (queue, quotas, priorities), so that the Slurm/GPU budget is divided fairly." Acceptance criteria: per-person/project quotas; a spend report. Source: OpenResearch managed compute, Claude Science usage analytics.
- **US-047 (Should)** · Computational Scientist · "As a computational scientist, I want cost/limit tracking across models and computations, so that I do not blow the grant budget." Acceptance criteria: a spend dashboard per project/run. Source: OpenChamber usage, Orca accounts.
- **US-048 (Should, rev.4)** · Computational Scientist · I want to compare a solver or algorithm against a baseline and audit a reported speedup. Acceptance requires a pinned build and identical test inputs, warm-up and raw repeated timings, units and a correctness comparison. A faster candidate returning the wrong result fails the comparison. Record hardware or input differences (FR-EXE-12).
- **US-049 (Must, rev.5)** · Computational Scientist · I want to run the same numerical problem on one CPU core, several CPU cores and a GPU and inspect where the work ran. On a suitable host run the same reference input with one thread, four OpenMP threads on four allocated cores, and a GPU implementation. Show observed worker/device use and compare all outputs with the reference under the declared tolerance. Repeat the GPU request on a CPU-only host and cancel an active run to verify the resource and job states (FR-EXE-13). Evidence comes from fixture instrumentation. Record CPU-only CI and real-device release results separately. The resource test may pass at any measured speedup.

## E5. Experimental data

- **US-050 (Must)** · Computational Scientist · "As a computational scientist, I want to register external experimental datasets (measurements, scans, instrument logs) in the project catalog with a description, provenance, and license, so that every dataset has a 'passport'." Acceptance criteria: a dataset card (source, method, units, version, checksum); a browsable catalog; the data itself stays local. Source: gap (no one in full); Claude Science (datasets in sessions) partially.
- **US-051 (Must)** · Computational Scientist · "As a computational scientist, I want data versioning and lineage (which run produced/consumed which data), so that recomputation is targeted rather than 'everything from scratch'." Acceptance criteria: a data↔run↔artifact lineage graph; a dataset fingerprint in the run provenance. Source: gap; OpenResearch (run snapshots) — half of the solution.
- **US-052 (Must)** · Computational Scientist · "As a computational scientist, I want support for standard physics/math data formats (HDF5/FITS/CSV/ROOT/npz, tabular instrument formats) with schema validation, so that data integration is not agent freelancing." Acceptance criteria: read/write via standard libraries; schema validation at import; errors are structured. Source: gap; Claude Science (scientific formats in life sci) as a pattern.
- **US-053 (Should)** · Reviewer · "As a reviewer, I want the data preprocessing pipeline as versioned code (no manual file edits), so that processing is reproducible." Acceptance criteria: every data transformation is a script+config in the repo; no 'manual' changes exist. Source: user practice (EVIDENCE/), OpenResearch (artifact folders).
- **US-054 (Could)** · Research Group · "As a research group, we want to publish a dataset (archive + card + DOI-compatible export), so that co-authors and reviewers receive the data in a standard way." Acceptance criteria: zip+manifest export; publication is optional, via an explicit action. Source: OpenResearch (explicit publication, .orx sharing).

## E6. Experiment theory and mathematical statistics

- **US-060 (Must)** · Computational Scientist · "As a computational scientist, I want an experiment design (DoE) module: factorial designs, Latin squares, power/sample-size analysis, so that a series of runs/measurements is statistically meaningful." Acceptance criteria: design choice → a plan among the artifacts; power computation for a given effect; the plan is linked to the experiment tree. Source: gap (no one); an explicit user requirement.
- **US-061 (Must)** · Computational Scientist · "As a computational scientist, I want a units and uncertainties block (SI, automatic unit transformation, error propagation), so that errors/units are never silently undermined." Acceptance criteria: quantities carry units and uncertainty; a dimensionality violation is an error; propagation is included in the report. Source: gap (no one); an explicit user requirement.
- **US-062 (Must)** · Computational Scientist · "As a computational scientist, I want a mathematical statistics library (hypothesis tests, confidence intervals, regressions, Bayesian methods, multiple-comparison correction), so that test choice and its interpretation follow rules rather than taste." Acceptance criteria: standardized wrappers with a report (statistic, p/CI, assumptions, effect size); a warning about violated assumptions. Source: gap (no one; Claude Science generic); an explicit user requirement.
- **US-063 (Should)** · Reviewer · "As a reviewer, I want automatic checking of the statistical claims in the text (which test, why, assumptions, corrections), so that the statistics in the manuscript survive review." Acceptance criteria: claim↔test consistency checking; flags for multiple comparisons/pseudoreplication. Source: gap; the Claude Science reviewer (advisory) as a pattern.
- **US-064 (Should)** · Computational Scientist · "As a computational scientist, I want measurement error models (calibrations, systematics, binning), so that error theory is present in the analysis explicitly." Acceptance criteria: systematics declared in the data config; inclusion in the final errors. Source: gap; experiment theory — an explicit user requirement.
- **US-065 (Should, rev.2)** · Computational Scientist · "As a computational scientist, I want help interpreting the results of statistical analysis (what the effect size means, the test's limitations), so that conclusions are not a mechanical sweep over p-values." Acceptance criteria: interpretation is tied to the standardized test report; warnings about typical mistakes (multiple comparisons, pseudoreplication). Source: external report (user story); an extension of US-062.

## E7. Verification and reliability

- **US-070 (Must)** · Reviewer · "As a reviewer, I want built-in adversarial review of artifacts (derivation/computation/text) with a fresh context and no access to the author's private rationale, so that the check is independent." Acceptance criteria: the review agent receives the claim/artifact and evidence, not hidden chain-of-thought; verdicts are dispositioned explicitly (accepted/dismissed/deferred with a reason). Source: the PhysicsIntern /review methodology; the Claude Science reviewer (advisory); T3 `ask()` approvals.
- **US-071 (Must)** · Reviewer · "As a reviewer, I want independent cross-checks of key claims (another method/implementation/dataset/formal proof/tool), so that confirmation strength is explicit." Acceptance criteria: a second route and shared dependencies are recorded; another agent/model alone is marked corroboration rather than independent confirmation; agreement/disagreement is reported. Source: user practice (EVIDENCE/ — independent GAP/Python checks), PhysicsIntern; revised in rev.3.
- **US-072 (Should)** · Researcher · "As a researcher, I want every derived quantitative result in a report/manuscript to be traceable to a run/artifact or cited external source, so that result integrity is verified automatically." Acceptance criteria: a result linter resolves value↔evidence; declared constants/examples and section numbering are exempt; placeholder metrics are blocked. Source: OpenResearch orx-paper integrity rule; scope clarified in rev.3.
- **US-073 (Should)** · Researcher · "As a researcher, I want guard rules on runs (divergence criteria, NaN detectors, budget limits), so that the autopilot does not burn resources in vain." Acceptance criteria: per-run/project rules; auto-stop and a flag. Source: OpenResearch per-run rules.
- **US-074 (Could)** · Research Group · "As a research group, we want scientific evals of the environment (regression tests on reference problems: integrals, ODEs, stats packages), so that model/toolchain updates do not degrade quality." Acceptance criteria: a set of reference problems; a before/after comparison. Source: Claude Science (ProtocolQA, BixBench) as a pattern.
- **US-075 (Should, rev.3)** · Computational Scientist · "As a computational scientist, I want numerical verification and validation as a guided workflow, so that a converged or agreeing agent answer is not mistaken for physical correctness." Acceptance criteria: analytical/manufactured-solution checks, mesh/time-step/iterative convergence, invariants, sensitivity/UQ, and validation against reference/experimental data where applicable; verification and validation are reported separately with applicability limits. Source: gap; established computational-science V&V methodology, added independently in rev.3.

## E8. Reproducibility and provenance

- **US-080 (Must)** · Reviewer · "As a reviewer, I want a provenance card for every artifact (code, environment, data, parameters, message history), so that the question 'where did this number come from' is answered in seconds." Acceptance criteria: the card opens from the artifact; export into the report. Source: Claude Science provenance records; OpenResearch SHA-256 snapshots.
- **US-081 (Must)** · Computational Scientist · "As a computational scientist, I want every agent reply containing numbers/files to carry tag-links to files and runs, so that replies are evidence-grounded by construction." Acceptance criteria: the reply contract is checked by the system; an untagged claim is marked as inference. Source: OpenResearch evidence contract.
- **US-082 (Should)** · Admin · "As an admin, I want compute environments (Python/R/package versions, images) captured automatically, so that reproduction does not depend on 'that one machine'." Acceptance criteria: an env manifest attached to the run; environment recreation from the manifest. Source: OpenResearch (snapshots), Claude Science (environment in provenance).
- **US-083 (Should)** · Researcher · "As a researcher, I want full project export (artifacts, chats, provenance) in an open format, so that the work outlives the platform's shutdown." Acceptance criteria: export without losing comments/history; verified for restoration. Source: the Prism anti-lesson (export lost data; the product was shut down after 339 days).
- **US-084 (Must, rev.3)** · Researcher · "As a researcher, I want all research objects and their relationships to live in one open research graph independent of any harness, so that switching agents does not fragment the investigation." Acceptance criteria: stable IDs and versioned schemas for claims/evidence/data/runs/artifacts/citations/reviews/publications; typed supports/contradicts/derivedFrom relations; export and migration work without the original harness; the graph is navigable in the UI. Source: independent architectural addition in rev.3.
- **US-085 (Should, rev.3)** · Reviewer · "As a reviewer, I want the project's claimed reproducibility level to be precise, so that stochastic or GPU non-determinism is not hidden behind a seed." Acceptance criteria: bitwise, tolerance-based numerical, or statistical reproducibility is declared per result; tolerances and known non-determinism are recorded; rerun comparison uses the declared criterion. Source: independent reproducibility addition in rev.3.
- **US-086 (Should, rev.4)** · Computational Scientist · I want a Jupyter notebook produced in Python, Julia or R to open and rerun with its intended kernel. For each language, import a fixture with stored output, preserve it on export and link the fresh result to its cell and environment. Withhold the kernel and verify that inspection still works. A cell depending on an out-of-order definition must fail on a clean run (FR-EXE-10). Repeat one cell after editing an upstream cell without rerunning it. Inspect both execution IDs, the executed source versions, kernel epoch and actual predecessor order. Preserve unknown provenance where the history is incomplete.
- **US-087 (Should, rev.4)** · Researcher · I want to bring my native Engee, Pluto, Quarto and R Markdown documents into the project. Import one genuine sample per format, inspect the supported content, export the exact original and see which features are readable, editable or executable. A vendor-only function in `.ngscript` is identified as requiring its runtime. Unsupported conversion features are listed before saving a separate copy (FR-EXE-11).
- **US-088 (Should, rev.4)** · Reviewer · I want to know which conclusions in a manuscript were affected by a changed input. Change a model parameter, see its dependent figure and claim flagged, inspect the before/after values, units and numerical check, and accept the revised result. The independent branch stays current and the old published revision still resolves to its original run (FR-PRV-08, FR-UIX-04). A checked rerun is displayed as pending alongside the previously published, stale revision until the reviewer accepts it. A concurrent change of target or binding produces a conflict.

## E9. Publication and communication

- **US-090 (Must)** · Computational Scientist · "As a computational scientist, I want a LaTeX pipeline with derived results resolved from runs/artifacts and a bibliography from the library, so that manuscript assembly is part of the environment." Acceptance criteria: compilation (tectonic/latexmk) in the environment; every derived quantitative result resolves to evidence; external constants/results carry citations; journal templates. Source: OpenResearch paper skill, Prism, Claude Science (LaTeX previews); numeric scope clarified in rev.3.
- **US-091 (Should)** · Research Group · "As a research group, we want collaborative manuscript editing with comments and AI edits via Keep/Undo, so that co-authors work in a single document." Acceptance criteria: co-editing; every AI contribution is reviewed; comments are preserved in export (the Prism anti-lesson). Source: Prism (the sole carrier), T3 guest links.
- **US-092 (Should)** · Computational Scientist · "As a computational scientist, I want figure generation as code (script+data→figure) with styles and TikZ export, so that every figure is reproducible." Acceptance criteria: figure=artifact with code and data; restyling without manual edits. Source: OpenResearch figures skill, Claude Science annotations.
- **US-093 (Could)** · Research Group · "As a research group, we want the response to journal reviewers as a structured artifact (point-by-point, traced to the changes), so that the revision is not chaos." Acceptance criteria: a response table with links to commits/artifacts. Source: gap; user practice (paper-reviews/).
- **US-094 (Could)** · Computational Scientist · "As a computational scientist, I want presentations/posters generated from the same artifacts, so that nothing has to be redrawn by hand." Acceptance criteria: export of figures/tables into slides. Source: Claude Science office suites; scientific slide skills.
- **US-095 (Should, rev.2)** · Computational Scientist · "As a computational scientist, I want help structuring a paper: an IMRaD outline (Introduction, Methods, Results, Discussion), an abstract, key takeaways, so that the manuscript starts from a skeleton rather than a blank page." Acceptance criteria: the IMRaD outline is an artifact; the abstract/takeaways are generated from the project's Established results. Source: external report (user story).

## E10. Agent core and orchestration

- **US-100 (Must)** · Computational Scientist · "As a computational scientist, I want sub-agents with briefs and permissions no wider than the parent's, so that task decomposition is safe." Acceptance criteria: delegation creates an isolated context; permissions are inherited with restriction. Source: OpenResearch delegate, T3 delegate_task, Orca coordinator→worker.
- **US-101 (Must)** · Computational Scientist · "As a computational scientist, I want parallel sessions in isolated worktrees/machines, so that agents do not conflict." Acceptance criteria: session→worktree; merge on completion. Source: all developer ADEs, OpenResearch.
- **US-102 (Should)** · Researcher · "As a researcher, I want Multi-run of one task across N models with best-of selection or merging (Fusion), so that model 'schools' can be compared on our problem." Acceptance criteria: N parallel runs; diffs side by side; merging of the strongest parts. Source: OpenChamber Multi-run+Fusion.
- **US-103 (Should)** · Computational Scientist · "As a computational scientist, I want role agents (writer, computational scientist, statistician, reviewer) as configurable personas with memory, so that the agent team mirrors the structure of a research group." Acceptance criteria: role=config (system prompt, skills, permissions, memory); memory is edited by the user. Source: Orca Bots (SOUL/MEMORY.md), Claude Science specialist agents, PhysicsIntern roles.
- **US-104 (Should)** · Computational Scientist · "As a computational scientist, I want mid-thread model switching and context transfer between providers, so that a model/limit change does not force starting the conversation over." Acceptance criteria: mid-thread switch; handoff with a context budget; "no silent fallback". Source: T3 portable handoffs, OpenResearch pinning.
- **US-105 (Must)** · Researcher · I want to open my preferred harness directly from a new ADEPT workspace. The initial catalog includes Claude Code, Codex, OpenCode, Cursor, Google Antigravity, Kimi Code, MiniMax Code, ZCode, DeepSeek Harness and Qoder. Test each shipped integration in the UI and CLI with its installed prerequisites: select it by name, authenticate if needed, stream a turn and inspect the outcome. Record the CLI/bridge versions and supported controls. Also register an unlisted ACP-compatible agent from a user profile. Show effective permissions and any missing prerequisite before the first turn. Pin the selected model and provider (FR-AGT-03, FR-AGT-07).
- **US-106 (Should)** · Research Group · "As a research group, we want durable workflows (agent-chain scripts with schedules, webhooks, and human approvals), so that routine cycles (data→recompute→report) run on a regular basis." Acceptance criteria: a workflow survives a restart; approval steps block until a human acts. Source: T3 Workflows, Orca triggers, OpenChamber scheduler.
- **US-107 (Must, rev.3)** · Computational Scientist · "As a computational scientist, I want every harness adapter to expose and prove its capabilities, so that 'supported' means known behavior rather than merely launching a CLI." Acceptance criteria: a versioned adapter contract; public conformance tests for streaming/tools/approvals/steering/cancel/resume/usage/sub-agents; capability differences appear before launch and in provenance; tier-1 status requires passing tests. Source: independent multi-harness addition in rev.3.
- **US-108 (Must, rev.3)** · Researcher · "As a researcher, I want one durable task timeline and reliable stop/pause/resume across agents and compute, so that control does not depend on a vendor's UI or reconnect behavior." Acceptance criteria: normalized plus raw events; deterministic reconnect/retry; cancellation reaches child agents/processes/scheduler jobs; actual blocked/failed states are shown; native terminal inspection remains available. Source: independent control-plane addition in rev.3.
- **US-109 (Should, rev.3)** · Computational Scientist · "As a computational scientist, I want handoff between harnesses to carry structured research state and evidence, not just a compressed transcript, so that the next agent can continue safely." Acceptance criteria: handoff includes graph IDs, objective, decisions, open questions, evidence, permissions, budgets, and environment references; recipient confirms supported and omitted fields. Source: extends T3 portable handoffs/OpenResearch briefs in rev.3.

## E11. Extensibility and integrations

- **US-110 (Must)** · Computational Scientist · "As a computational scientist, I want to connect tools and data via MCP, so that the environment can be extended without forking the code." Acceptance criteria: per-project MCP config; servers visible to agents. Source: all except Prism.
- **US-111 (Must)** · Computational Scientist · "As a computational scientist, I want skill packages (methods, templates, analysis scripts) with inheritance across projects, so that the group's methodology gets reused." Acceptance criteria: skill=folder of instructions+scripts; a project can inherit the group library. Source: Claude Science Agent Skills, OpenResearch skills, PhysicsIntern skills.
- **US-112 (Should)** · Admin · "As an admin, I want an integration catalog (databases, git hosts, trackers, data platforms) with one-click enablement at the organization level, so that connectors do not have to be assembled by hand." Acceptance criteria: a catalog with per-org enable/disable. Source: OpenChamber (160+), Claude Science (enabled by default + org-level disable).
- **US-113 (Should)** · Computational Scientist · "As a computational scientist, I want a CLI/SDK for the environment itself, so that agents and scripts can drive the environment itself (worktrees, runs, triggers), making it 'agent-programmable'." Acceptance criteria: full CLI parity with the UI. Source: Orca CLI, T3 CLI, OpenResearch orx.
- **US-114 (Could)** · Research Group · "As a research group, we want an open marketplace of skills/plugins for scientific methods, so that wheels are not reinvented." Acceptance criteria: a community catalog; package review/signing. Source: Orca plugins, OpenChamber gallery.
- **US-115 (Could, rev.2)** · Computational Scientist · "As a computational scientist, I want engineering support for computational code inside the environment: syntax highlighting for Python/R/**Julia** and a built-in debugger (breakpoints, stepping), so that the analysis can be fixed without going out to a third-party IDE." Acceptance criteria: highlighting for scientific languages; a debugger for Python in the sandbox. Source: external report (user story "an IDE with debugging support").
- **US-116 (Should, rev.3)** · Research Group · "As a research group, we want discipline-specific capabilities delivered as versioned domain packs on a neutral core, so that mathematics, physics, engineering, and computer science evolve without separate forks." Acceptance criteria: a pack declares schemas/tools/connectors/templates/evals and compatibility; disabling it leaves core projects portable; initial packs cover the four target families; proprietary scientific software is an optional adapter, never a core dependency. Source: independent scope/architecture addition in rev.3.

## E12. Security, privacy, governance

- **US-120 (Must)** · Researcher · "As a researcher, I want granular session permission modes (from supervised to full) and explicit approvals of dangerous actions, so that the autopilot can be trusted in measured doses." Acceptance criteria: 4 modes like T3's; the default is NOT full access (the T3/Orca anti-lesson); approvals are revoked on disconnect. Source: T3 permission modes; OpenResearch "held request never allows by accident".
- **US-121 (Must)** · Researcher · "As a researcher, I want raw data and code to stay within my infrastructure by default, so that what gets published is results, not raw data." Acceptance criteria: local-first; outward only via explicit actions; ZDR/privacy mode with cloud models (the Prism anti-lesson). Source: Claude Science, OpenResearch, OpenChamber.
- **US-122 (Should)** · Reviewer · "As a reviewer, I want append-only logs of agent actions and audit export, so that incidents can be investigated and reproducibility materials prepared." Acceptance criteria: a log that cannot be overwritten; JSON/CSV export. Source: OpenResearch append-only logs; the T3 anti-lesson (no audit export).
- **US-123 (Should)** · Admin · "As an admin, I want opt-in (not opt-out) telemetry and a transparent policy, so that GDPR/internal policies are complied with." Acceptance criteria: off by default; what is collected is documented. Source: the OpenResearch (opt-out on) and T3 (GDPR dispute) anti-lessons.
- **US-124 (Could)** · Admin · "As an admin, I want SSO/SCIM and scientific quality evals for organizations, so that deployment complies with IT norms." Acceptance criteria: SSO/SCIM; periodic evals with a report. Source: Claude Science (SSO/SCIM, Compliance API, evals).
- **US-125 (Should, rev.2)** · Researcher · "As a researcher, I want to manage accounts and API keys of all agent providers in one place (multi-account without logout), so that a single provider's limits can be worked around without switching dances." Acceptance criteria: several accounts per provider; limit tracking with reset dates; fallback follows user rules, not a 'silent' one. Source: Orca (multi-account switching), external report (user story).
- **US-126 (Must, rev.3)** · Researcher · "As a researcher, I want agent and tool code to run in a real least-privilege sandbox, so that a worktree is never mistaken for a security boundary." Acceptance criteria: default-deny filesystem/network/resource policy; explicit grants and secret scopes; child-process cancellation; equivalent declared controls for remote/HPC execution; escape tests are release-blocking. Source: independent security addition in rev.3.
- **US-127 (Should, rev.3)** · Researcher · "As a researcher, I want papers, web pages, tool outputs, extensions, and handoffs treated as untrusted inputs, so that research content cannot silently take control of the agent or exfiltrate data." Acceptance criteria: content/instruction separation; injection and egress warnings; redaction and provider-egress preview; permission manifests and integrity checks for adapters/skills/plugins; exfiltration tests. Source: independent threat-model addition in rev.3.

## E13. Localization and accessibility (rev.3)

- **US-130 (Must, rev.3)** · Researcher · "As a researcher, I want the UI, agent answers, manuscripts, and notifications to have independently selectable languages, so that I can work in one language and publish in another." Acceptance criteria: no hard-coded UI strings; versioned message catalogs and scientific glossary; locale-aware display with canonical stored values; Unicode/CJK and pseudolocalization tests; changing UI language never rewrites formulas/code/data or existing artifact language. Source: user requirement and independent i18n addition in rev.3.
- **US-131 (Should, rev.3)** · Research Group · "As an international research group, we want broad language coverage without waiting for core releases, so that new community translations are installable as data-only packs." Acceptance criteria: EN/RU/zh-CN targeted for the first public release; ES/DE/FR/JA/KO/pt-BR next; pack completeness/fallback is visible; packs cover onboarding/help/errors/templates as well as menus; terminology review and versioning are supported. Source: explicit expansion beyond the original EN+RU minimum.
- **US-132 (Should, rev.3)** · Researcher · "As a researcher, I want keyboard-first and accessible primary workflows, so that mission control remains efficient and usable by people with different access needs." Acceptance criteria: full keyboard path/command palette, focus and screen-reader semantics, scalable text, reduced motion, non-color-only statuses; WCAG 2.2 AA target for primary workflows. Source: independent UX addition in rev.3.

## E14. Cross-harness quality and release acceptance (rev.3)

- **US-140 (Must, rev.3)** · Research Group · "As a research group, we want each release to prove the same golden scientific workflows across supported harnesses, so that compatibility and scientific integrity are measurable." Acceptance criteria: public test projects cover derivation, experiment/data, citation, verification, interruption/cancel/resume, and export/restore; a capability matrix records degraded behavior; all derived results/citations in golden artifacts resolve to evidence; critical security failures block release. Source: independent release-gate addition in rev.3.

---

## Summary

| Priority | Count | Epics |
|---|---|---|
| **Must** | 37 | agent/harness control plane, experiments, canonical research graph, data, DoE/units/statistics, CAS, verification, provenance, literature, publications, sandboxing, i18n architecture, release gates |
| **Should** | 43 | goals, multi-run/Fusion, role agents, workflows, co-editing, audit/evals, numerical V&V, reproducibility classes, notebooks, domain packs, localization coverage, accessibility |
| **Could** | 10 | compute pool, DOI export, skills marketplace, SSO, posters, PRISMA reviews, debugging/Julia |
| **Won't** | — | laboratory equipment control, built-in life-sciences/clinical specialization, fully autonomous "AI scientist" without HITL, proprietary lock-in, general-purpose IDE replacement (see TS §3) |

**90 stories in 15 epics (E0–E14).** 
