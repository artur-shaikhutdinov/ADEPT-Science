# ADEPT Science

**ADEPT Science** is a local-first, multi-harness <strong><ins>A</ins></strong>gent <strong><ins>D</ins></strong>evelopment <strong><ins>E</ins></strong>nvironment for the <strong><ins>P</ins></strong>hysical and <strong><ins>T</ins></strong>echnical Sciences (physics, engineering, computer science, and mathematics).

It provides a single host control plane for orchestrating AI coding/research agents alongside verifiable scientific computation (SymPy CAS, SciPy ODE, Pint SI units, MCP tools), OS-level sandboxes, immutable SHA-256 provenance, blind cross-harness adversarial review, and a shell-agnostic React web & Electron desktop workbench.

## V-06.3-E · Linked manuscripts ([PR #48](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/48))

[Windows, Ubuntu and macOS CI](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/runs/50678399154) passed on 11f5d6c. The local Windows run passed 178 tests and 60 editor layouts. Release acceptance and the TeX redistribution review remain open.

Use the graph mode selector to inspect result provenance, a manuscript, hypothesis branches or revision history. Select a root and depth to narrow the graph before exporting SVG or JSON. Overview and change impact remain available.

Opening a project with V-06.3-B fragments shows an imported manuscript at revision zero. Save it to create the first committed revision. If a second client changes the draft, choose **Compare edits**, review the base, local text and latest version, then save a merged draft. Ctrl+S commits the reviewed revision.

If Zotero confirmation is interrupted, use **Check receipt** to look up the local record without resending. If the receipt is missing, inspect the remote item before retrying.

**Needs You** groups committed manuscript issues by document and reason. Open a task to switch projects and review its document. Accepting a calculation makes a replacement available. The author still decides whether to update the text.

Open **PDF · Tectonic** in the editor to compile and inspect a document. The built-in PDF.js reader supports page navigation, zoom, and text search. In References, open a copied PDF (up to 64 MiB) and choose **Use page** to fill the citation locator. This action leaves reading confirmation to the author. The reader stores page and zoom locally for each source or manuscript revision. [CI on Windows, Linux and macOS](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/runs/50476980827) passed for 5b38473 before the reader update.

A manuscript’s BibTeX export uses the cited source revisions. The library download includes uncited works too. Both preserve imported publication types when the metadata matches and retain arXiv identifiers.

Review BibTeX with `adept citation import PROJECT FILE.bib --preview`. Omit `--preview` to import records. The importer stops at the first conflict and reports how many entries were saved. Use `adept citation export PROJECT DIRECTORY` to create a new `references.bib`. Compare a source with `adept citation verify PROJECT ID [Crossref|DataCite|arXiv]` or select **Compare metadata** in References. This sends the identifier to the selected service and displays field differences. Reading confirmation remains a separate author decision.

Based on [PR #45](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/45). The Manuscript inspector opens a versioned Markdown editor in the Scientific Workbench. Try the isolated Linked manuscript tutorial to inspect an accepted oscillator result, its trajectory and the associated table. A new scientific decision leaves quoted values unchanged until an author approves the update.

LaTeX export includes ADEPT Article and Report, IEEE Journal and Conference, REVTeX APS and Preprint, Springer Nature (sn-jnl) and Elsevier (elsarticle). The Electron lab exercises the change from R1 to R2, independent review, author confirmation, checksum validation and directory restore. The [pinned Windows engine](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/runs/50645724713) compiled all eight templates in English and Russian in AppContainer. With the verified kit staged, use `adept manuscript export PROJECT DOCUMENT NEW_DIRECTORY final --pdf` to include the PDF, source and engine hashes in the publication package. In the teaching article the PDF contains a vector plot of the named linear series and the first six rows of the trajectory. The package also preserves the original SVG and full JSON observations. The built-in excerpt renderer handles one linear or log series with vertical error bars (up to 4,000 displayed observations, with extrema sampling disclosed in the caption) and up to five columns of JSON tables, with an 8 MiB combined input budget. Other assets remain separate. The library supports attaching PDFs from a system picker or selecting a stored Zotero PDF. The Zotero panel previews individual record transfers, collection creation and renaming. Both Zotero Desktop 10.0.11 and Web passed collection creation, write, import, update, stale version rejection and readback with separate synthetic items. The [three-platform workflow](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/runs/50448117032) passed at 60c2320. A Windows portable QA build produced a draft PDF in the isolated lab. Full synchronization and release acceptance remain open. Use `adept graph impact PROJECT NODE_ID` to preview affected dependencies or choose Change impact in the graph inspector. The inspector exports SVG and JSON. The [initial CI run](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/runs/50369452992) exposed a hidden review control on macOS. The lab now opens Evidence directly from the editor and tests that interaction at 200% zoom.

For numbered equations, put `{{equation:period}}` at the end of display math and reference it with `{{eqref:period}}`. Use `{{ref:signal}}` for the numbered `{{figure:signal}}` or `{{table:signal}}` in the same document. Long Markdown tables repeat headers across groups of up to 16 rows. Calibration excerpts use the original numeric rows.

For a local Windows kit, place the pinned executable alongside `files.json` and `bundle/`. Run `python scripts/tex-engine-notices.py engine-review.tar.gz KIT` with the matching build artifact before setting `ADEPT_BUILD_TEX_KIT` to that directory. The build checks both hashes. Use `python scripts/tex-source-audit.py KIT CACHE report.json --fetch` to compare resources with archived TeX Live distributions. Omit `--fetch` to repeat offline. The report records matches and patches. Distribution review remains open.

For Windows memory sampling, build first and run `python test/v063-memory.py 5 NEW_DIRECTORY` with psutil available. The trace excludes Electron and records aggregate working sets with and without the test driver. The driver runs the export and recovery steps after the GUI closes. Samples cannot rule out shorter spikes.

On Windows, run `node test/v063e-layout.ts` after building to capture the populated manuscript editor at five window sizes, three zoom levels, two languages and both themes. The 60 combinations passed locally. Run `node test/v063d-benchmark.ts 1048576 --time` to exercise time matching between two independently indexed tables with a 0.1 s tolerance. The [branch CI history](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/ci.yml?query=branch%3Afeat%2Fv06-3-e-linked-manuscript-zotero-provenance) is separate from release acceptance.

For a compatible numerical comparison, choose **Save A/B snapshot**. Open References in a document and insert the saved snapshot as historical. The publication includes the host-generated JSON with both references, parameters, checks and up to 100 tabular differences. Only snapshots of two previously accepted, checked attempts qualify for final publication. Dataset-only comparisons remain drafts. Live A/B rebinding remains open.

[Windows, Linux and macOS CI](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/runs/50648612273) passed for a614fa3 after integrating main through #56. The Windows suite on that revision passed 174 tests including three-way citation updates. New manuscript revisions trace live comparison dependencies separately from frozen historical references. After a lost update response, Check receipt verifies the version and reviewed fields by readback without resending. New records carry a client-assigned key and version zero so a lost creation response can be checked by key after restart. Zotero notes and PDF highlights are selected per source. Review the full note replacement before sending plain text. Highlights are import-only. Imported materials retain the citation revision, upstream version and CAS digest. Synthetic tests cover note changes, conflict rejection and highlight import. Live checks covered bibliographic records and collections only.

The Windows run on fac3dc6 matched 5,242,880 timestamp pairs from two 5 GiB inputs in 129.515 seconds and exported all 524,288 differences. The Windows CI review test raced the evidence preview. It now waits for both the selected reviewer and the enabled confirmation control.

References now pages through the whole library in groups of 25. Search matches titles, keys, authors, dates, journals, DOI and arXiv identifiers. The in-memory index stores search fields by immutable revision. Selected records are reread and verified before returning a page. Run `node test/v063e-library-benchmark.ts` for the host query benchmark over 10,000 synthetic events and real CAS objects.

The manuscript editor shares a Markdown tree with validation and TeX export. Use GFM tables, inline and display math, heading navigation, synchronized split scrolling and citation suggestions with `[@`. Code examples keep literal insertion tokens.

Insert **A/B comparisons** with live checks when the publication depends on current evidence. Both projects must remain available for final export. Historical snapshots stay pinned to the reviewed result. Replacing linked and historical references requires separate choices in the editor.

Choose **Zotero changes** for new and modified bibliographic records. Desktop and Web keep independent download positions for each project, library and server instance. Previews, cancellations and failed imports leave items pending. Use **Full rescan** to check for missing linked items. This check preserves the local sources. Notes, PDFs and collections remain separate actions.

Use Select multiple on a Zotero search page to preview up to 50 records. Choose import or, for linked records, a metadata update. No change is checked by default. Review conflicts before selecting a change. A failed precondition affects that record only. An uncertain acknowledgement stops the batch and leaves the in-flight receipt ID for recovery. Cancellation stops before the next record.

ADEPT stores a hash for each agreed bibliographic field in the local host database. The link separates projects, channels, server instances, libraries, Zotero keys and citation IDs. Import retains independent local edits. Conflicting edits require explicit confirmation after preview. Updates to existing records can send the title, year, journal, DOI and URL. Empty values, remote-only edits, structured creators and precise dates are preserved. The host blocks repeat sends of the same citation edit after acknowledgement, including across Desktop and Web. It treats Desktop users/0 as potentially matching any personal Web library. Group libraries are scoped by group ID. The restart and conflict test uses synthetic records.

An open blocking objection prevents quantitative comparison and creation of new A/B snapshots. Prior snapshots retain their original evidence. The compact inspector and workbench share this rule. Resolve the objection and refresh to compare again.

In References, open Historical A/B snapshots and choose Check sources. When both open projects have unambiguous accepted successors, recalculate, compare the reports and explicitly replace draft references. The original snapshot remains available. Closed projects and unbound datasets cannot supply a replacement. The resulting link still identifies a historical snapshot.

The impact view retains converging paths to the same manuscript revision. Compact inspector tabs use shorter labels with full accessible names. The local suite passed 137 tests and [all three CI jobs](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/runs/50476029351) on a866ca9. Offline fixtures now include a vector plot and a table to exercise the Springer Nature table environment. To check the 18 scenario logs run `node test/v063-final-acceptance.ts LOG_DIRECTORY`. Supply `unit.log`, `electron.log`, `layout.log`, `stand.log`, `plots.log`, `gib1.log`, `gib5.log`, `desktop.log` and `web.log`. The JSON output identifies observed test markers, missing evidence and SHA-256 digests. Review the tested revisions, remaining requirements and portable acceptance separately.

## Security Hardening & Audit Stabilization (SEC-01 – SEC-04)

Following the external security & UX audit ([#46](https://github.com/artur-shaikhutdinov/ADEPT-Science/issues/46)), three focused hardening PRs landed on `main` with green three-platform CI:

- **SEC-01 ([PR #47](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/47), `be38211`, [checks](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/47/checks)):** Malformed percent-encoding in static HTTP paths returns `400 Bad Request` instead of crashing the host control plane; adds stream error handling.
- **SEC-02 (server) & SEC-03 ([PR #52](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/52), `da4d5a4`, [checks](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/52/checks), closes [#50](https://github.com/artur-shaikhutdinov/ADEPT-Science/issues/50)):** Exact `Origin` and `Host` allow-lists on `/rpc` and static HTTP, pre-authentication window (`host.hello`-only, 5 s deadline, 64 KiB frame and fragmented-message cap), constant-time SHA-256 `timingSafeEqual` token check, and strict static HTTP security headers (`Content-Security-Policy` with port-scoped `connect-src` and `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Referrer-Policy`, `COOP`/`CORP`). Desktop migration from `file://` to `adept://app` follows in the second PR for [#49](https://github.com/artur-shaikhutdinov/ADEPT-Science/issues/49).
- **SEC-04 ([PR #54](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/54), `bb7dde1`, [checks](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/54/checks), closes [#51](https://github.com/artur-shaikhutdinov/ADEPT-Science/issues/51)):** Hardened `createGitRunner` / `runGit` across all workspace and snapshot git call sites (disabling `core.fsmonitor`, hooks, external diff/textconv, and repository-local filter/diff drivers via `GIT_CONFIG_COUNT`, stripping inherited `GIT_*` env vars, and failing closed with `gitUnavailable` if `git < 2.31` or config listing fails). **User-visible notes:** changes inside submodules are ignored (`--ignore-submodules=all`), repository-local filter drivers (e.g. `git lfs install --local`) are not executed during status, and hosts with `git < 2.31` or unparsable `.git/config` report `isGitRepo: false` / `git: null` with `gitUnavailable`.

## V-06.3-D.2 · Workspace tabs

[PR #45](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/45) follows [#44](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/44) ([green CI](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/runs/49815620776)). [Three-platform checks](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/45/checks).

Back, Forward and Chat stay in place. When result tabs overflow, use the chevrons on the right to scroll. The inspector and workspace share one header height. A sine wave identifies the oscillator tutorial.

## V-06.3-D.1 · Opening and comparing results

[PR #44](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/44) builds on [#43](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/43) ([green CI](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/runs/49806672666)). [Three-platform checks](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/44/checks).

Choose either tutorial on the welcome screen. Open a result directly in the center and use Back or Forward to revisit the inspector. Compare a numeric figure series with two table columns using their original observations.

## V-06.3-D · Scientific workspace

[PR #43](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/43) builds on merged [#42](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/42). [Windows, Linux and macOS checks](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/43/checks) cover the gallery, artifact views and comparisons.

Open the Scientific Workbench from the welcome screen to explore seven artifact types in a separate teaching project. Pin tabs per project and compare sources across open projects. Imported proofs and training traces carry their original status. Table comparisons support keys, mutual nearest timestamps, explicit conflict resolution and optional reuse of B. Save a Markdown or JSON report with the first 100 changes, or stream the complete CSV. Comparisons do not create research attempts.


## Windows AppContainer · process startup on build 26300

[PR #42](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/42) · [Three-platform checks](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/42/checks). Based on [#41](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/41), merged as `d1e293b` with [green CI](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/runs/49701588911).

The Windows launcher supplies a per-attempt `LOCALAPPDATA` for the AppContainer environment. Its Python probe checks the actual token and writes a temporary file before reporting `win-job-appcontainer`. Both native helpers stop if the security attributes cannot be installed. Node uses the frozen entry path without requesting drive-root access. Packaged Node runs use a temporary read-only Electron runtime so that the installation directory keeps its original permissions. To inspect the active driver, use `adept sandbox-probe PROJECT` on a freshly started host.

## V-06.3-C.1 · Desktop save dialog

[PR #40](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/40) merged as `b7020d7` with [green Windows, Linux and macOS checks](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/runs/49654818206). [Follow-up #41](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/41) saves the figure and its provenance in one dialog. Choose a new filename. Existing files are protected. The sidecar records the selected basename and the SHA-256 of the saved bytes.

## V-06.3-C.1 · Vector PDF and large observation tables

[PR #40](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/40) · [Windows, Linux and macOS CI](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/ci.yml). Based on [#39](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/39), merged as `257e804` with green three-platform CI.

In Desktop, open a chart and choose **Export → PDF** for a single vector page with a separate SHA-256 provenance file. Choose publication width in millimetres and position or hide the legend. Use `\includegraphics[width=\linewidth]{figure.pdf}` with the LaTeX `graphicx` package. Browser sessions use the system print dialog.

Scroll through indexed datasets, drag or Shift-click a rectangular selection and export its visible columns in the active sort order. Calibration tables above 65,536 rows use verified CAS blocks. Zoom into a calibration chart to query observations from the indexed table. Use **Cancel** during ingestion or fitting to abandon the operation.

After building, run `node test/v063c-acceptance.ts` for Electron checks and `pnpm exec electron test/v063c1-render.cjs` for 100,000-point rendering. Run `node test/v063c1-large.ts 1` and `node test/v063c1-large.ts 5` separately on a machine with sufficient temporary disk space. Each run creates an isolated sample and uses a simulated file chooser.

## V-06.3-C · Experimental datasets and scientific charts

[PR #39](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/39) tracks the three-platform checks. Based on [#38](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/38) (merged, three-platform CI passed). Follow [CI for this branch](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/ci.yml).

Import CSV, TSV or JSON from Evidence, inspect indexed pages and statistics, plot columns, and fit linear, quadratic, power or exponential models. The managed tutorial adds a weighted calibration (CAL1) alongside R1, R2 and unit-error. A fit uses the filtered observations independently of display sampling. Use the observations table for full-resolution CSV.

Use `adept export-dir PROJECT NEW_DIRECTORY`, `adept import-dir DIRECTORY NEW_PROJECT` and `adept verify PROJECT` for directory transfer. External datasets require local relinking. Run `node test/v063c-acceptance.ts` after building. The opt-in `node test/v063c-benchmark.ts 1 5` needs substantial free temporary space for generated files, indexes and multiple project copies.

## V-06.3-B · Scientific data and manuscripts

[PR #38](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/38) · [Three-platform CI status](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/38/checks)

After [PR #37](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/37) and its three passing OS checks, the scientific store uses only V2. Run the offline migration with the host stopped before opening an older project. Keep the backup private. Historical images retain their original bytes and do not imply that raw samples exist.

```sh
node scripts/migrate-science-v2.ts PROJECT --check
node scripts/migrate-science-v2.ts PROJECT --apply
node dist/cli.mjs verify PROJECT
node dist/cli.mjs artifact-get PROJECT R2 trajectory --part series --encoding utf8
node dist/cli.mjs manuscript-bind PROJECT '{"fragmentId":"period","attemptId":"R2","artifactId":"period","template":"T = {{result}}"}'
node dist/cli.mjs manuscript-export-preview PROJECT
node dist/cli.mjs manuscript-export PROJECT NEW_DIRECTORY --mode final --format both
```

New oscillator attempts store a quantity, a figure with numeric series and a table. Quantity comparisons convert B into A units through Pint. The host verifies the whole CAS object even for a partial read (8 MiB per block). Use `epistemic-record/get/list/history` to manage dependencies. Use `manuscript-list/get/history` to inspect author decisions. Send `fragmentId` and `expectedRevision` in JSON to `manuscript-propose-update`, `manuscript-accept-update`, `manuscript-keep-previous` or `manuscript-mark-historical`. Stale references require explicit draft export. Historical references retain their original acceptance receipt. Markdown and LaTeX sources ship with local assets, checksums and provenance. PDF compilation and bibliography management are separate steps.

---

## Milestone Progress (3-OS CI Verified)

Every milestone is verified across **Windows (`windows-latest`), Linux (`ubuntu-latest`), and macOS (`macos-latest`)** in GitHub Actions:

| Milestone | Status | Delivered Scope | CI Workflow |
|---|---|---|---|
| **P0** | Complete | Local-first event journal, SHA-256 CAS, SQLite single-writer lock, crash-recovery boundaries, Electron vs Rust/WebView shell benchmark | [p0.yml](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/p0.yml) (on-demand) |
| **V-01** | Complete | Durable review decisions (`Accepted`/`Rejected`), conflict detection (`REVIEW_CONFLICT`), desktop/CLI agreement, client outbox reconciliation | [ci.yml](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/ci.yml) |
| **V-02** | Complete | Frozen dirty/untracked snapshots, OS sandboxes (`bwrap` Linux, `sandbox-exec` macOS, Win32 Job/AppContainer Windows), process-tree supervisor | [ci.yml](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/ci.yml) |
| **V-03** | Complete | User-level Host Control Plane (`apps/server` IPC + WS `v1`), 10 built-in harnesses + custom `acp:<slug>` registration, safe `supervised` default, conformance suite | [ci.yml](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/ci.yml) |
| **V-04** | Complete | Canonical research graph, segmented NDJSON journal, sharded CAS, `packages/science` (SymPy CAS + SciPy ODE + Pint SI + MCP stdio server), adversarial review objections | [ci.yml](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/ci.yml) |
| **V-05** | Complete | Shell-agnostic `apps/web` (React 19 + KaTeX + EN/RU i18n) + thin `apps/desktop` (Electron 45 over WS `v1`), workspace & terminal RPCs, legacy stack removal | [ci.yml](https://github.com/artur-shaikhutdinov/ADEPT-Science/actions/workflows/ci.yml) |
| **V-05.1** | Complete (`PR #14`–`#18`) | Real blind cross-harness `review.dispatch` (fail-closed), AST-safe SymPy worker, clean-room packaging (`dist/adept-win-sandbox.exe`, `PYTHONPATH`), `O(Δ)` warm open + `StreamHub`, real `node-pty` (`ConPTY`/`openpty`) + `@xterm/xterm` (5,000-line scrollback, UTF-8, replay-guard), isomorphic `contracts/browser.ts`, auto-injected `adept-mcp` & `PLAYBOOK.md`, `plan_gate`, `queue`/`steer`/`stop_unconfirmed`, Codex v2 (`thread/resume`, `item/*`, `turn/diff/updated`), `ThreadLease`, durable threads, `zustand` + `@base-ui/react` + `@xyflow/react` provenance graph | 15/15 3-OS CI |
| **V-05.2** | Complete (`PR #19`, `#21`, `#22`, `#24`, `#25`, `#26`, `#27`) | ConPTY/xterm & legacy-journal hotfixes (`PR-A #19`); Obsidian Dark / Crisp Paper Light WCAG AA design system, resizable 3-pane shell, dedicated 5-tab `SettingsView`, research-first Welcome Screen, floating `ComposerIsland`, `LayerStack`, persistent drafts & physical `e.code` shortcuts (`PR-B1 #21`); host-level `host.sample.open` isolation, cross-project `Needs You` unique keys + project badges, Codex `modelNotFound` diagnostics & `ModelHealthStore` (without touching `config.toml`), origin-thread async persistence & `<1000px` full-screen overlays (`PR-B1.1 #22`); thread-scoped agent session isolation (`ThreadSessionRegistry`), unconditional Host `project.demo` sample guard, sample history deduplication & dynamic EN/RU system card/status localization (`PR-B1.2 #24`); Scientific Workbench & Evidence Inspector (`PR-B2 #25`): 4 independent statuses, Selected Result First, zero-match filter reset, mandatory objection reason & `REVIEW_CONFLICT` banner, unified `ScientificSelection` with Back/Forward & stale RPC guard, arbitrary 2-attempt `ComparisonPanel` + shared-axis SVG overlay, `ReviewDispatchModal` + `review.packet.preview` digest parity, `ProvenanceGraph v2`, separated Repo/HEAD/Worktree `Diff & Files`, 3-column `Notebook Trace`, `Needs You v2`, global `CommandPalette`, strict model provenance (`requestedModel` / `resolvedModel` / `modelSelectionVerified`) + early secret-scrubbed Raw Wire; acceptance fixes (`PR-B2.1 #26`): unified `deduplicateScientificChecks` (`3/3` across Inspector, Comparison, EvidencePacket & Graph), real `Needs You` wait times (`ts` on `schema: 2` events + `resultMeta`), full `ScientificSelection` context restoration, exact SVG overlay end-marker `cy` + axis ticks + 4-status & checks/tolerances comparison, sticky Selected Result action bar, swimlane graph layout, `@container` responsive tabs (0 overflow at 100/150/200% zoom), complete RU localization & per-thread harness/model persistence; final acceptance polish (`PR-B2.2 #27`): persisted reviewer harness/model policy + unavailability warning, stable check alignment (`alignChecksForComparison`) with separate A/B tolerances, Custom ACP validation/reset/edit/remove, honest localized 4-state harness diagnostics + model catalog in `SettingsView`, and truly sticky Selected Result actions bar | 15/15 3-OS CI |
| **V-06** | In Progress (`PR #28`–`#45`, `#47`–`#48`, `#52`, `#54`, `#67`–`#73`) | **V-06.1 (`PR #28`–`#30`):** Generalized `ResultManifest v2` (`schema: 2`, versioned `TypedArtifactRef`, offline migration in V-06.3-B), `ReproducibilitySpec` (`bitwise`/`numerical`/`statistical` + `conditions[]`) & sandboxed `adept rerun-verify`, epistemic research graph (`citation`, `dead_end`, `manuscript_fragment` + directional cycle-safe typed stale propagation), JCGM 100/101 metrology engine (base-SI GUM + Monte Carlo, affine absolute-vs-interval temperature semantics, AST unit audit), strict `finishV2` / `Project.restore` provenance consistency invariants. **V-06.2 (`PR #31`) & V-06.2.1 (`PR #32`):** Host-persisted `HostConfigStore` (`expectedRevision` `CONFIG_CONFLICT`, `host.config.changed` broadcast, idempotent `localStorage` migration), native 3-OS Keychain (`dist/adept-win-keychain.exe` Win32 Credential Manager, macOS `security -i`, Linux `secret-tool`, fail-closed `KEYCHAIN_UNAVAILABLE`, zero WS secret transport), hardened Electron trusted IPC (`senderFrame` + URL check), per-harness minimal environment isolation + Custom ACP `executableDigest`-bound credential grants, cross-chunk `StreamingSecretScrubber` (len ≥ 4), full-lifecycle `supervised` permission ceiling (`defaultPermissionMode !== "full"`, active session downgrade & approval revocation), 25s ACP model discovery with unified isolated env, split cache TTLs, live-session model harvesting & capability badges (`contextWindow`, `thinkingVariants`, `Default (<model>)`), bundled portable conformance agents (`dist/mock-acp-agent.mjs`, `dist/mock-codex-agent.mjs`) with `ELECTRON_RUN_AS_NODE=1` & 30s timeout, persisted `HarnessDiagnosticsStore` (`conformancePassed`, `liveVerified` & `lastLiveTurnAt`/`Model`), CLI `secret`/`config`/`harness-conformance`, and 7-tab `SettingsView` (EN/RU). **V-06.3-A (`PR #33`) – V-06.3-A.3 (`PR #34`–`#35`, `#37`):** Task-scoped `PlanApprovalScope` (host-only canonical `taskPromptDigest` ignoring client-spoofed fields, mandatory `taskId`, server-constructed `[APPROVED_PLAN_EXECUTION]` prompt transmitting exact approved revision steps & persisting `executionPromptDigest`, restart-safe session binding on approval), durable `PlanProposed`/`PlanDecided` journal replay & live `broadcastInbox` `Needs You` transitions (`0→1→0→1→1→0`), `harness.plan.revise` with revision history & diff, unified single plan card (collapsible raw agent response, original task quote, decision actor/time, inline `"Suggest changes"` editor), friendly `M3.1-Flash (Default)` label in `ModelPicker`, expandable `7/7 Passed` Conformance breakdown in `SettingsView`, and session restoration after Electron restart. **V-06.3-B – V-06.3-E (`PR #38`–`#45`, `#48`):** V2 scientific store & manuscript bindings (`#38`), indexed datasets/charts/fits (`#39`), vector PDF export & virtual calibration tables (`#40`), single-dialog figure+provenance save (`#41`), Windows AppContainer startup fixes (`#42`), Scientific Workbench & cross-project artifact/table comparisons (`#43`–`#44`), workspace tab navigation polish (`#45`), and linked manuscripts, Zotero research library, offline Tectonic PDF publishing & provenance graph v3 (`#48`). **Audit Security Hardening, R0 Tooling & Wave A (`PR #47`, `#52`, `#54`, `#67`–`#73`):** HTTP malformed-URL 400 guard (SEC-01), strict WS/HTTP Origin & Host allow-lists, pre-auth window, `timingSafeEqual` token check & static security headers (SEC-02/03), fail-closed hardened git runner across workspace & snapshots (SEC-04), R0 contributor tooling (`CONTRIBUTING.md`, Prettier + `.git-blame-ignore-revs`, `oxlint` + `oxlint-tsgolint` in CI, closes [#60](https://github.com/artur-shaikhutdinov/ADEPT-Science/issues/60)), **Wave A FUN-01 (`PR #70` `bfddd57` & follow-up `PR #73` `cb4273c`, closes [#57](https://github.com/artur-shaikhutdinov/ADEPT-Science/issues/57)):** Linux non-UTF-8 locale fix (`LC_ALL=C.UTF-8` in `desktop-fixture.ts`), in-memory review outbox fallback (`useSyncExternalStore`) with localized warning banner when IndexedDB is unavailable, Chromium CI logging & failed-suite artifact upload across all five Electron suites, and **Wave A UX-02/UX-05 (`PR #72`, `5d26ab9`, closes [#58](https://github.com/artur-shaikhutdinov/ADEPT-Science/issues/58)):** inline approval card in chat stream synchronized with Needs You via `harness.approval.list`, localized "Waiting for your approval" turn status, collapsed-rail approval badge + accessible counter, and compact post-decision record (960 px Electron E2E). Next: audit stabilization ([#46](https://github.com/artur-shaikhutdinov/ADEPT-Science/issues/46)/[#55](https://github.com/artur-shaikhutdinov/ADEPT-Science/issues/55) Wave A & R1–R6), `V-06.4`–`V-06.6` | [3-OS verification](https://github.com/artur-shaikhutdinov/ADEPT-Science/pull/73/checks) · consolidated in PR #36 |
| **V-07** | Planned | `zh-CN` language pack, honest 10-harness qualification matrix (`conformancePassed` vs `liveVerified`), 3-OS Packaged Clean-Room Gate | — |

---

## Architecture

```text
packages/
  contracts/            # Zod v4 schemas, RPC v1 types (browser.ts = 0 node: imports; node.ts = SHA-256)
  domain/               # Pure deterministic reducers, research graph, stale propagation (0 Node I/O)
  storage/              # Segmented NDJSON journal, sharded SHA-256 CAS, O(Delta) SQLite index & writer lock
  execution/            # Frozen snapshots, OS sandbox drivers (bwrap / seatbelt / Win32 Job), supervisor
  harness/              # 10 built-in harness profiles + custom acp:<slug>, ACP/Codex/stream-json transports, ModelHealthStore, plan_gate, ThreadLease
  harness-conformance/  # Deterministic cross-platform protocol conformance suite & mock agents
  science/              # Python science worker (AST-safe SymPy CAS, SciPy ODE, Pint SI) + MCP stdio server
apps/
  server/               # Single user-level Host Control Plane daemon (IPC + loopback WS v1, node-pty, StreamHub, threads, host.sample.open)
  web/                  # Shell-agnostic React 19 UI (zustand, @base-ui/react, @xyflow/react, @xterm/xterm, KaTeX, SettingsView, LayerStack, EN/RU)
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

See [CONTRIBUTING.md](CONTRIBUTING.md) for the checks a pull request must pass and the project rules.

```sh
pnpm format:check       # Prettier formatting check (pnpm format rewrites)
pnpm lint               # oxlint: no-empty, no-explicit-any, no-floating-promises (apps/server)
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

---

## License

MIT
