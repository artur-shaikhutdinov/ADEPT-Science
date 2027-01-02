import { latestProof } from "./lean.ts";
import { currentFragments } from "./manuscript.ts";
import { verifyPublication } from "./publication.ts";
import { paperAssets } from "./paperAssets.ts";
import { escapeTex, paperTex } from "./paperTex.ts";
import fs from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  canonical,
  digest,
  isDecided,
  ServiceError,
  publicationEvents,
} from "../../../packages/contracts/src/index.ts";
import {
  bindingInput,
  canonicalLocator,
  documentInput,
  sourceInput,
  logical,
  equationLabels,
  formatCitation,
  manuscriptTree,
  scan,
  type ManuscriptBinding as Binding,
  type ManuscriptIssue,
} from "../../../packages/contracts/src/paper.ts";
import { duplicateSource, searchLibrary } from "./librarySearch.ts";
import { acceptanceBefore } from "../../../packages/domain/src/index.ts";
import { replaceFile, type Project } from "../../../packages/storage/src/index.ts";
import type {
  EventRecord,
  ManuscriptRevision as Doc,
  StoredComparison,
} from "../../../packages/contracts/src/index.ts";
import type { RpcParams, RpcResult } from "./rpc-params.ts";
import { withdrawalNote, withdrawnAcceptance, type WithdrawnAcceptance } from "./withdrawnCitations.ts";
// @ts-ignore citation-js ships without declaration files
import { Cite } from "@citation-js/core";
import { originalRecords } from "./bibRecords.ts";
import "@citation-js/plugin-bibtex";
function fail(message: string): never {
  throw new ServiceError("INVALID_REQUEST", message);
}
function conflict(): never {
  throw new ServiceError("REVIEW_CONFLICT", "Document or evidence changed");
}
const fingerprint = (v: unknown) => digest(canonical(v));
function getBinding(project: Project, input: ReturnType<typeof bindingInput.parse>): Binding {
  const m = project.results.get(input.attemptId) ?? fail("Unknown attempt");
  const a = m.artifacts.find(x => x.artifactId === input.artifactId) ?? fail("Unknown artifact");
  const receipt = project.bindings.get(m.bindingId)?.reviews[input.attemptId];
  let value = a.label;
  if (a.kind === "quantity") {
    if (a.value == null) fail("Missing quantity");
    const n = (x: number) => (input.digits == null ? String(x) : x.toFixed(input.digits));
    const u = a.uncertaintyGUM ?? a.uncertaintyMC;
    value = n(a.value) + (u == null ? "" : " ± " + n(u)) + " " + a.unit;
  } else if (a.kind === "proof") value = a.theorem + " [reported: " + a.status + " · " + a.toolchain + "]";
  else if (a.kind === "metrics")
    value = input.metric
      ? input.metric + " = " + (a.scalars[input.metric] ?? fail("Unknown metric"))
      : JSON.stringify(a.scalars);
  else if (a.kind === "dataset_ref") value += " SHA-256 " + a.digest;
  return {
    ...input,
    bindingId: m.bindingId,
    inputRevision: m.attempt.inputRevision,
    semanticId: a.semanticId ?? a.artifactId,
    kind: a.kind,
    value,
    artifactDigest: a.digest,
    manifestDigest: fingerprint(m),
    ...(receipt ? { reviewEventId: receipt.eventId } : {}),
  };
}
// V-06.3-B fragments remain journal records. Until the first save, the document
// is a projection and has no CAS object, sequence number or publication identity.
function legacyDocument(project: Project, manuscriptId: string): Doc | undefined {
  const heads = currentFragments(project);
  if (!heads.length) return;
  const bindings: Binding[] = [];
  const importedFragments: NonNullable<Doc["importedFragments"]> = [];
  const paragraphs = heads.map(f => {
    const key = "b-" + digest(f.fragmentId);
    const b = getBinding(project, { key, attemptId: f.attemptId, artifactId: f.artifactId });
    if (f.manifestDigest !== b.manifestDigest || f.artifactDigest !== b.artifactDigest || f.bindingId !== b.bindingId)
      fail("Legacy fragment digest mismatch");
    if (f.historical) {
      b.historical = f.nodeId;
      // Also if it was withdrawn since then (#110).
      const acceptance = acceptanceBefore(project.bindings.get(b.bindingId), f.attemptId, f.seq);
      if (acceptance) b.reviewEventId = acceptance.eventId;
    }
    if (b.kind !== "quantity") b.value += " [" + b.artifactDigest.slice(0, 12) + "]";
    bindings.push(b);
    importedFragments.push({ fragmentId: f.fragmentId, revision: f.revision, nodeId: f.nodeId, key, seq: f.seq });
    return f.template.replace(
      "{{result}}",
      () => "{{" + (b.kind === "quantity" ? "result" : b.kind) + ":" + key + "}}",
    );
  });
  const text = paragraphs.join("\n\n");
  const language = /[А-Яа-яЁё]/.test(text) ? "ru" : "en";
  return {
    manuscriptId,
    revision: 0,
    archived: false,
    bindings,
    importedFragments,
    title: language === "ru" ? "Импортированная рукопись" : "Imported manuscript",
    text,
    language,
    authors: "",
    template: "article",
    proposals: [],
    sources: {},
    exceptions: {},
  };
}

export function snapshotEvidence(project: Project, ref: { attemptId: string; artifactId: string }) {
  const binding = getBinding(project, { key: "comparison", attemptId: ref.attemptId, artifactId: ref.artifactId });
  return {
    binding,
    eligibility: status(project, { ...binding, historical: "A/B" }),
    educational: project.results.get(ref.attemptId)?.metadata?.educational === true,
  };
}
/** Whether a decision accepted what `b` cites, in force or withdrawn since then. */
function wasAccepted(project: Project, b: Binding) {
  const history = project.bindings.get(b.bindingId)?.decisionHistory ?? [];
  return history.some(h => h.eventId === b.reviewEventId && h.candidate === b.attemptId && h.decision === "Accepted");
}
/**
 * `recorded`: `b` is a citation of a saved document. One that is marked as historical there keeps the acceptance it was
 * marked with after its withdrawal (#110). To mark it takes an acceptance in force.
 */
function status(project: Project, b: Binding, recorded = false) {
  const m = project.results.get(b.attemptId),
    bind = project.bindings.get(b.bindingId);
  if (!m || !bind) return "missing_source";
  const a = m.artifacts.find(x => x.artifactId === b.artifactId);
  if (!a || a.digest !== b.artifactDigest || fingerprint(m) !== b.manifestDigest) return "unresolved";
  const attemptSummary = project.summary().attempts.find(r => r.id === b.attemptId);
  const latestRepro = attemptSummary?.reproducibilityVerifications?.at(-1);
  if (
    m.checks.some(c => !c.passed && c.blocking !== false) ||
    attemptSummary?.verifications?.some(v => v.blocking && !v.passed) ||
    (latestRepro !== undefined && !latestRepro.passed) ||
    [...project.objections.values()].some(
      o => o.targetAttempt === b.attemptId && o.severity === "blocking" && o.status === "open",
    )
  )
    return "failed_checks";
  if (
    a.kind === "proof" &&
    (a.status === "blocked" ||
      a.sorryCount ||
      a.unapprovedAxioms.length ||
      latestProof(project, { attemptId: b.attemptId, artifactId: a.artifactId, sourceDigest: a.sourceDigest })
        ?.status !== "verified")
  )
    return "unverified_proof";
  const inForce =
    bind.decisions[b.attemptId] === "Accepted" &&
    !!b.reviewEventId &&
    bind.reviews[b.attemptId]?.eventId === b.reviewEventId;
  if (!inForce && !(recorded && b.historical && wasAccepted(project, b))) return "candidate_pending";
  if (b.historical) return "historical";
  if (
    bind.accepted !== b.attemptId &&
    bind.accepted &&
    project.results.get(bind.accepted)?.attempt.inputRevision === bind.target &&
    !project.staleExplanation("attempt:" + bind.accepted)
  )
    return "update_available";
  if (
    bind.target !== b.inputRevision &&
    [...project.results.values()].some(
      r =>
        r.bindingId === b.bindingId &&
        r.attempt.inputRevision === bind.target &&
        !isDecided(bind.decisions[r.attempt.attemptId]) &&
        !project.staleExplanation("attempt:" + r.attempt.attemptId),
    )
  )
    return "candidate_pending";
  return bind.accepted === b.attemptId &&
    bind.target === b.inputRevision &&
    !project.staleExplanation("attempt:" + b.attemptId)
    ? "current"
    : "stale";
}
function candidate(project: Project, b: Binding) {
  const bind = project.bindings.get(b.bindingId);
  const attemptId = bind?.accepted ?? conflict();
  const matches = project.results
    .get(attemptId)
    ?.artifacts.filter(a => a.kind === b.kind && (a.semanticId ?? a.artifactId) === b.semanticId);
  if (matches?.length !== 1 || (attemptId === b.attemptId && b.reviewEventId === bind?.reviews[attemptId]?.eventId))
    conflict();
  const next = getBinding(project, {
    key: b.key,
    attemptId,
    artifactId: matches[0].artifactId,
    ...(b.digits != null ? { digits: b.digits } : {}),
    ...(b.metric ? { metric: b.metric } : {}),
  });
  if (status(project, next) !== "current") conflict();
  return next;
}
// Reuse the manuscript acceptance policy and semantic match, including
// uniqueness. A missing project must never silently resolve to the owner.
export function refreshComparisonSide(project: Project, previous: Binding) {
  const state = status(project, previous);
  let binding = previous;
  if (state !== "current") {
    try {
      binding = candidate(project, previous);
    } catch {
      return { state };
    }
  }
  const artifact = project.results.get(binding.attemptId)?.artifacts.find(a => a.artifactId === binding.artifactId);
  if (!artifact || status(project, binding) !== "current") return { state };
  return {
    state,
    ref: {
      projectId: project.projectId,
      attemptId: binding.attemptId,
      artifactId: binding.artifactId,
      inputRevision: binding.inputRevision,
      digest: binding.artifactDigest,
      kind: binding.kind,
      label: artifact.label,
    },
  };
}
function bib(text: string) {
  const originals = originalRecords(text);
  const preprints = new Map<string, string>();
  if (/eprint/i.test(text)) {
    const entries = new Cite(text, {
      forceType: "@bibtex/text",
      target: "@bibtex/entries+list",
      generateGraph: false,
      strict: true,
      maxChainLength: 10,
    }).data;
    const entry = z.object({ label: z.string(), properties: z.record(z.string(), z.unknown()) });
    for (const { label, properties } of entry.array().parse(entries)) {
      const archive = properties?.archiveprefix ?? properties?.eprinttype;
      if (String(archive).toLowerCase() === "arxiv" && properties.eprint)
        preprints.set(label, String(properties.eprint));
    }
  }
  return new Cite(text, {
    forceType: "@bibtex/text",
    maxChainLength: 10,
    target: "@csl/list+object",
    generateGraph: false,
    strict: true,
  }).data.map(x =>
    sourceInput.parse({
      citeKey: x.id,
      title: x.title,
      authors: x.author?.map(a => a.literal || [a.family, a.given].filter(Boolean).join(", ")).join(" and "),
      year: String(x.issued?.["date-parts"]?.[0]?.[0] ?? ""),
      journal: x["container-title"],
      arxiv: typeof x.id === "string" ? preprints.get(x.id) : undefined,
      doi: x.DOI,
      url: x.URL,
      original: (typeof x.id === "string" ? originals.get(x.id) : undefined) ?? new Cite(x).format("bibtex"),
      resolvedBibTeX: new Cite(x).format("bibtex"),
    }),
  );
}
type Edge = { kind: string; targetId: unknown };
type CompiledPaper = {
  bytes: Buffer;
  hash: string;
  sourceDigest: string;
  kit: { engineHash: string; noticesHash?: string; bundleHash: string; files: number };
};

export function paperRpc(
  project: Project,
  method: string,
  p: RpcParams,
  requestId?: string,
  compiled?: CompiledPaper,
  inboxBatch?: { citations?: Map<string, EventRecord> },
  resolveProject?: (id: string) => Project | undefined,
): RpcResult {
  project.assertHealthy();
  const events = project.events.filter(e => publicationEvents.includes(e.type));
  // The record an event points to: the JSON object that save() (or another host writer) stored.
  const data = (e: EventRecord) => JSON.parse(project.bytes(String(e.data.digest)).toString());
  const verifiedPeers = new Set<Project>();
  // The `data` that save() writes into each event it commits.
  const meta = (e: EventRecord) => e.data.data as { logicalId: string; revision: number; commandDigest?: string };
  const fp = fingerprint({ method, p });
  const replay = requestId && project.events.find(e => e.requestId === requestId);
  if (replay) {
    if (meta(replay)?.commandDigest !== fp) throw new ServiceError("REQUEST_ID_REUSED", "Different request");
    return data(replay);
  }
  function save<T extends { revision: number; title?: unknown }>(
    type: string,
    kind: string,
    id: string,
    obj: T,
    edges: Edge[] = [],
    prev?: EventRecord,
  ) {
    if (!requestId) fail("requestId required");
    const revision = obj.revision;
    const nodeId = "paper:" + kind + ":" + id + ":" + revision;
    const hash = project.json(obj);
    project.commit({
      requestId,
      type,
      data: {
        kind,
        label: obj.title || id,
        nodeId,
        digest: hash,
        data: { logicalId: id, revision, commandDigest: fp },
        edges: prev ? [...edges, { kind: "supersedes", targetId: prev.data.nodeId }] : edges,
      },
    });
    return obj;
  }
  const sources = new Map<string, EventRecord>();
  const docs = new Map<string, EventRecord>();
  for (const e of events) {
    if (e.data.kind === "citation") sources.set(meta(e).logicalId, e);
    if (e.data.kind === "manuscript_fragment") docs.set(meta(e).logicalId, e);
  }
  const citations = () => [...sources.values()].map(data);
  if (method === "library.search" || method === "citation.list")
    return searchLibrary(project, [...sources.values()], p);
  if (method === "citation.import.preview") return bib(z.string().max(4000000).parse(p.text));
  if (method === "citation.exportBibTeX") return citations().map(bibEntry).join("\n");
  if (method === "citation.import.apply") method = "citation.create";
  if (method.startsWith("citation.")) {
    const id = logical.parse(p.citationId),
      old = sources.get(id);
    if (method === "citation.history")
      return events.filter(e => e.data.kind === "citation" && meta(e).logicalId === id).map(data);
    if (method === "citation.get") return old ? data(old) : fail("Missing source");
    if ((old ? meta(old).revision : 0) !== p.expectedRevision) conflict();
    if (
      !["citation.create", "citation.update", "citation.confirmReading"].includes(method) ||
      !!old === (method === "citation.create")
    )
      fail("Invalid source action");
    // confirmReading has an `old` source: the action check above fails without one.
    const src = method === "citation.confirmReading" && old ? data(old) : { ...sourceInput.parse(p.source), read: [] };
    if (duplicateSource(project, [...sources.values()], id, src)) conflict();
    if (method === "citation.confirmReading")
      src.read.push(canonicalLocator(z.string().trim().min(1).parse(p.locator)));
    return save(
      method === "citation.confirmReading" ? "CitationReadingConfirmed" : "CitationRevisionRecorded",
      "citation",
      id,
      { ...src, citationId: id, revision: p.expectedRevision + 1 },
      [],
      old,
    );
  }
  if (method === "graph.branch.create" || method === "graph.deadEnd.record") {
    const dead = method === "graph.deadEnd.record";
    const id = logical.parse(p.nodeId),
      reason = z.string().trim().min(1).parse(p.reason);
    const nodes = project.graphSnapshot().nodes;
    if (
      !nodes.some(n => n.id === p.from && n.kind === (dead ? "hypothesis" : "dead_end")) ||
      nodes.some(n => n.id === "paper:" + (dead ? "dead_end" : "hypothesis") + ":" + id + ":1")
    )
      fail("Invalid branch");
    return save(
      "ResearchBranchCreated",
      dead ? "dead_end" : "hypothesis",
      id,
      {
        title: z.string().min(1).parse(p.title),
        reason,
        from: p.from,
        revision: 1,
      },
      [{ kind: dead ? "derivedFrom" : "branchedFrom", targetId: p.from }],
    );
  }
  const snapshots = events.filter(e => e.type === "PublicationExported");
  if (method === "publication.list") return snapshots.map(data);
  if (method === "publication.get")
    return data(snapshots.find(e => meta(e).logicalId === p.publicationId) ?? fail("Unknown publication"));
  const legacyId = "legacy-" + digest(project.projectId);
  const legacy =
    !docs.has(legacyId) &&
    (method === "manuscript.document.list" || p.manuscriptId === legacyId) &&
    project.events.some(e => e.type === "EpistemicNodeRecorded" && e.data.kind === "manuscript_fragment")
      ? legacyDocument(project, legacyId)
      : undefined;
  if (method === "manuscript.document.list") {
    const list = [...docs.values()].map(e => {
      const { authors, archived } = data(e);
      return { manuscriptId: meta(e).logicalId, title: e.data.label, authors, revision: meta(e).revision, archived };
    });
    if (legacy) list.push({ manuscriptId: legacyId, title: legacy.title, authors: "", revision: 0, archived: false });
    return list;
  }
  // A single synchronous inbox refresh shares the index across all documents.
  const byKey = inboxBatch?.citations ?? new Map([...sources.values()].map(e => [data(e).citeKey, e]));
  if (inboxBatch) inboxBatch.citations = byKey;
  const id = logical.parse(p.manuscriptId);
  const history = events.filter(e => e.data.kind === "manuscript_fragment" && meta(e).logicalId === id);
  const prev = docs.get(id),
    revision = history.length + 1;
  const version = (i: number) => data(history[i - 1] ?? fail("Missing revision"));
  if (method === "manuscript.revision.list")
    return history.map(e => ({
      ...meta(e),
      digest: e.data.digest,
      action: e.type,
      seq: e.seq,
    }));
  if (method === "manuscript.revision.get") return version(p.revision);
  if (method === "manuscript.revision.diff") return { before: version(p.a), after: version(p.b) };
  const fresh = method === "manuscript.document.create";
  if (fresh === !!(prev || legacy)) conflict();
  const baseDigest = legacy ? fingerprint(legacy) : prev?.data.digest;
  let doc: Doc = prev
    ? data(prev)
    : (legacy ?? {
        ...documentInput.parse(p.document),
        manuscriptId: id,
        revision: 0,
        bindings: [],
        proposals: [],
        archived: false,
        sources: {},
        exceptions: {},
      });
  const draft = path.join(project.dir, "drafts", digest(id) + ".json");
  const readDraft = () => (fs.existsSync(draft) ? JSON.parse(fs.readFileSync(draft, "utf8")) : null);
  if (method === "manuscript.draft.get") return readDraft();
  const analyze = () => {
    const issues: ManuscriptIssue[] = [];
    const bindings = doc.bindings.map(b => ({
      ...b,
      status: doc.proposals.some(v => v.key === b.key) ? "proposal_pending" : status(project, b, true),
    }));
    const tree = manuscriptTree(doc.text);
    const tokens = scan(doc.text, tree);
    const equations = equationLabels(doc.text, tokens, tree);
    const captions = new Map<string, string>();
    const counters = { figure: 0, table: 0 };
    for (const t of tokens) {
      if ((t.type !== "figure" && t.type !== "table") || captions.has(t.key)) continue;
      const label =
        t.type === "figure"
          ? doc.language === "ru"
            ? "Рисунок"
            : "Figure"
          : doc.language === "ru"
            ? "Таблица"
            : "Table";
      captions.set(t.key, label + " " + ++counters[t.type]);
    }
    // Older versions stored a page in the language of the interface. Those records stay as they are: every comparison of
    // two locators uses the canonical form.
    const verifiedLocators = new Map<number, { key: string; locator: string; at: number; digest: string }>();
    const readings = new Map<string, Set<string>>();
    for (const t of tokens) {
      if (t.type !== "cite" || !t.locator) continue;
      const head = byKey.get(t.key);
      const hash = doc.sources[t.key];
      if (!head || !hash || head.data.digest !== hash) continue;
      if (!readings.has(hash)) readings.set(hash, new Set((data(head).read ?? []).map(canonicalLocator)));
      const locator = canonicalLocator(t.locator);
      if (readings.get(hash)?.has(locator))
        verifiedLocators.set(t.at, {
          key: t.key,
          locator,
          at: t.at,
          digest: hash,
        });
    }
    const resolved = tokens.map(t => {
      const issue = (code: string) => issues.push({ code, at: t.at, label: t.raw });
      let value = t.raw;
      const signature = fingerprint([t.at, doc.text.slice(Math.max(0, t.at - 60), t.at + t.raw.length + 60)]);
      if (t.type === "number") {
        const basis = doc.exceptions[signature];
        if (!basis) issue("UNBOUND_NUMBER");
        else if (typeof basis !== "string" && basis.role === "citation") {
          const source = basis.source;
          const active = source && verifiedLocators.get(source.at);
          if (
            !active ||
            !source ||
            active.digest !== source.digest ||
            active.locator !== canonicalLocator(source.locator) ||
            active.key !== source.key
          )
            issue("UNBOUND_NUMBER");
        }
      } else if (t.type === "comparison" || t.type === "comparison-current") {
        const live = t.type === "comparison-current";
        const event = events.find(e => e.type === "ComparisonSnapshotCreated" && e.data.digest === t.key);
        if (!event) issue("UNRESOLVED_BINDING");
        else {
          const snapshot: StoredComparison = data(event);
          const ru = doc.language === "ru";
          const accepted =
            snapshot.evidence?.length === 2 && snapshot.evidence.every(e => e?.eligibility === "historical");
          if (!accepted) issue("UNACCEPTED_RESULT");
          if (live && accepted) {
            const failures = new Set<string>();
            for (const [index, side] of (snapshot.evidence ?? []).entries()) {
              const ref = snapshot.refs?.[index];
              const b = side?.binding;
              if (
                !ref ||
                !("attemptId" in ref) ||
                !b ||
                b.attemptId !== ref.attemptId ||
                b.artifactId !== ref.artifactId ||
                b.artifactDigest !== ref.digest ||
                b.inputRevision !== ref.inputRevision
              ) {
                failures.add("UNRESOLVED_BINDING");
                continue;
              }
              const peer = ref.projectId === project.projectId ? project : resolveProject?.(ref.projectId);
              if (!peer || peer.projectId !== ref.projectId) {
                failures.add("MISSING_SOURCE");
                continue;
              }
              peer.assertHealthy();
              const state = status(peer, { ...b, historical: undefined });
              if (state !== "current") failures.add(state.toUpperCase());
              if (peer !== project && method.startsWith("manuscript.export") && !verifiedPeers.has(peer)) {
                peer.verify();
                verifiedPeers.add(peer);
              }
            }
            for (const code of failures) issue(code);
          }
          value =
            (accepted ? "" : ru ? "[Черновик] " : "[Draft] ") +
            (snapshot.evidence?.some(e => e?.educational) ? (ru ? "[Учебный пример] " : "[Teaching example] ") : "") +
            (live
              ? ru
                ? "Связанное сравнение A/B"
                : "Linked A/B comparison"
              : ru
                ? "Исторический снимок A/B"
                : "Historical A/B snapshot") +
            " · " +
            t.key.slice(0, 12) +
            (snapshot.quantity
              ? " · Δ (B − A) = " +
                snapshot.quantity.delta +
                (snapshot.quantity.deltaUnit ? "\u00a0" + snapshot.quantity.deltaUnit : "")
              : (ru ? " · Изменённых строк " : " · Changed rows ") + snapshot.table?.counts.changedRows);
        }
      } else if (t.type === "equation" || t.type === "eqref") {
        const number = equations.get(t.key);
        if (!number) issue("BROKEN_REFERENCE");
        else value = t.type === "equation" ? "\\tag{" + number + "}" : "(" + number + ")";
      } else if (t.type === "placeholder") issue("PLACEHOLDER");
      else if (t.type === "cite") {
        value = formatCitation(t, doc.language);
        const e = byKey.get(t.key);
        if (!e) issue("UNRESOLVED_CITATION");
        else if (doc.sources[t.key] !== e.data.digest) issue("CITATION_CONFLICT");
        else if (!t.locator) issue("MISSING_LOCATOR");
        else if (!verifiedLocators.has(t.at)) issue("UNREAD_SOURCE");
      } else {
        const b = bindings.find(x => x.key === t.key);
        if (!b || !(t.type === "result" || t.type === b.kind || t.type === "ref"))
          issue(t.type === "ref" ? "BROKEN_REFERENCE" : "UNRESOLVED_BINDING");
        else if (t.type === "ref" && !captions.has(t.key)) issue("BROKEN_REFERENCE");
        else {
          value =
            (b.historical ? "[historical " + b.attemptId + " — " + b.historical + "] " : "") +
            (t.type === "ref"
              ? captions.get(t.key)!
              : (t.type === "figure" || t.type === "table" ? captions.get(t.key) + " · " : "") + b.value);
          if (!["current", "historical"].includes(b.status)) issue(b.status.toUpperCase());
        }
      }
      return { ...t, value, signature };
    });
    let rendered = doc.text;
    if (!inboxBatch)
      for (const t of [...resolved].reverse())
        rendered = rendered.slice(0, t.at) + t.value + rendered.slice(t.at + t.raw.length);
    return {
      ...doc,
      bindings,
      issues,
      rendered,
      verifiedLocators: [...verifiedLocators.values()],
      resolved,
      baseDigest,
      allowed: !issues.length,
    };
  };
  if (
    [
      "manuscript.document.get",
      "manuscript.validate",
      "manuscript.export.preview",
      "manuscript.impact",
      "manuscript.binding.list",
    ].includes(method)
  )
    return analyze();
  if (p.expectedRevision !== revision - 1 || ((prev || legacy) && p.baseDigest !== baseDigest)) conflict();
  if (method === "manuscript.revision.save" && "expectedDraft" in p && (readDraft()?.fp ?? null) !== p.expectedDraft)
    conflict();
  if (method === "manuscript.draft.save") {
    const current = readDraft();
    if (current?.requestId === requestId && requestId && current.fp === fp) return current;
    if (!requestId || current?.fp !== p.previous) conflict();
    const next = {
      text: z.string().max(2000000).parse(p.text),
      baseDigest: p.baseDigest,
      requestId,
      fp,
    };
    fs.mkdirSync(path.dirname(draft), { recursive: true });
    replaceFile(draft, JSON.stringify(next), 0o600);
    return next;
  }
  if (method === "manuscript.draft.discard") {
    if (readDraft()?.fp !== p.previous) conflict();
    fs.rmSync(draft, { force: true });
    return true;
  }
  if (legacy && method.startsWith("manuscript.export")) fail("Save the imported manuscript before exporting");
  /** What the text cites as historical and was withdrawn since then. It does not stop an export, but the export says so. */
  const withdrawnCitations = (view: ReturnType<typeof analyze>) => {
    const found = new Map<string, WithdrawnAcceptance>();
    const add = (peer: Project | undefined, b: Binding | undefined) => {
      const withdrawn = peer && b && withdrawnAcceptance(peer, b, b.reviewEventId);
      if (withdrawn) found.set(canonical([peer.projectId, b.artifactId, b.reviewEventId]), withdrawn);
    };
    for (const { type, key } of view.resolved) {
      if (type === "comparison") {
        const event = events.find(e => e.type === "ComparisonSnapshotCreated" && e.data.digest === key);
        const { refs, evidence }: Partial<StoredComparison> = event ? data(event) : {};
        for (const [index, side] of (evidence ?? []).entries()) {
          const id = refs?.[index]?.projectId;
          add(id === project.projectId ? project : id === undefined ? undefined : resolveProject?.(id), side?.binding);
        }
      } else if (!["cite", "number", "equation", "eqref", "placeholder", "comparison-current"].includes(type)) {
        const b = view.bindings.find(b => b.key === key);
        if (b?.historical) add(project, b);
      }
    }
    return [...found.values()];
  };
  if (method === "manuscript.export.source") {
    const view = analyze();
    const notes = withdrawnCitations(view).map(w => withdrawalNote(w, view.language === "ru"));
    const mode = z.enum(["draft", "final"]).parse(p.mode);
    const format = z.enum(["tex", "md", "bib"]).parse(p.format);
    if (mode === "final" && !view.allowed)
      throw new ServiceError("CANDIDATE_INELIGIBLE", "Unresolved issues", view.issues);
    project.verify();
    const warning = mode === "draft" ? "DRAFT — " + view.issues.length + " unresolved\n\n" : "";
    const content =
      format === "tex"
        ? paperTex(
            { ...view, text: view.rendered },
            warning,
            references(project, view.sources),
            linkedAssets(project, view) + texNotes(notes),
          )
        : format === "md"
          ? warning + "# " + view.title + "\n\n" + view.rendered + mdNotes(notes)
          : Object.values(view.sources)
              .map(hash => bibEntry(JSON.parse(project.bytes(hash).toString())))
              .join("\n");
    if (Buffer.byteLength(content) > 1024 * 1024)
      throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", "Use directory export");
    return {
      content,
      sha256: digest(content),
      format,
      revision: view.revision,
    };
  }
  if (method === "manuscript.export") {
    if (!requestId) fail("requestId required");
    const mode = z.enum(["draft", "final"]).default("final").parse(p.mode);
    const view = analyze();
    const publicationId = fingerprint([project.projectId, requestId]);
    if (z.boolean().default(false).parse(p.includePdf) !== Boolean(compiled)) fail("PDF must be compiled by the host");
    const { hashes } = publish(project, view, withdrawnCitations(view), p, compiled);
    return save(
      "PublicationExported",
      "publication",
      publicationId,
      {
        publicationId,
        revision: 1,
        manuscriptId: id,
        documentRevision: doc.revision,
        baseDigest: view.baseDigest,
        mode,
        hashes,
      },
      [{ kind: "derivedFrom", targetId: prev?.data.nodeId }],
    );
  }

  let event = "ManuscriptRevisionCommitted";
  switch (method) {
    case "manuscript.document.create":
      event = "ManuscriptCreated";
      break;
    case "manuscript.document.update":
    case "manuscript.revision.save":
      Object.assign(doc, documentInput.parse(p.document));
      break;
    case "manuscript.document.archive":
      doc.archived = true;
      event = "ManuscriptArchived";
      break;
    case "manuscript.document.restore":
      doc.archived = false;
      event = "ManuscriptRestored";
      break;
    case "manuscript.revision.restore":
      doc = version(p.revision);
      break;
    case "manuscript.document.duplicate": {
      const dest = logical.parse(p.newId);
      if (docs.has(dest)) conflict();
      return commit(
        {
          ...doc,
          manuscriptId: dest,
          revision: 1,
          title: documentInput.shape.title.parse(p.title),
          archived: false,
        },
        "ManuscriptCreated",
        undefined,
      );
    }
    case "manuscript.citation.refresh": {
      const t = scan(doc.text).find(t => t.at === p.at && t.type === "cite") ?? fail("Missing citation");
      doc.sources[t.key] = String((byKey.get(t.key) ?? fail("Missing source")).data.digest);
      break;
    }
    case "manuscript.classify": {
      const view = analyze();
      const t = view.resolved.find(t => t.at === p.at && t.type === "number") ?? fail("Select a number");
      const role = z.enum(["constant", "example", "structural", "citation"]).parse(p.role);
      const source =
        role === "citation"
          ? (view.verifiedLocators.find(s => s.at === p.citationAt) ?? fail("Confirm reading at the cited location"))
          : undefined;
      doc.exceptions[t.signature] = {
        role,
        revision,
        actor: userInfo().username,
        ...(source ? { source } : {}),
      };
      break;
    }
    case "manuscript.rebind": {
      const input = bindingInput.parse(p.binding);
      const previous = doc.bindings.find(b => b.key === input.key) ?? fail("Missing binding");
      const next = getBinding(project, input);
      if (previous.kind !== next.kind || previous.semanticId !== next.semanticId) fail("Incompatible artifact");
      if (previous.kind === "quantity") {
        const unit = (b: Binding) =>
          project.results.get(b.attemptId)?.artifacts.find(a => a.artifactId === b.artifactId && a.kind === "quantity");
        const a = unit(previous),
          b = unit(next);
        if (a?.kind !== "quantity" || b?.kind !== "quantity" || a.unit !== b.unit) fail("Unit conversion required");
      }
      if (status(project, next) !== "current") conflict();
      doc.bindings[doc.bindings.indexOf(previous)] = next;
      doc.proposals = doc.proposals.filter(b => b.key !== next.key);
      break;
    }
    case "manuscript.bind": {
      const input = bindingInput.parse(p.binding);
      if (doc.bindings.some(b => b.key === input.key)) conflict();
      const b = getBinding(project, input);
      doc.bindings.push(b);
      const at = z
        .number()
        .int()
        .min(0)
        .max(doc.text.length)
        .parse(p.at ?? doc.text.length);
      doc.text =
        doc.text.slice(0, at) +
        "{{" +
        (b.kind === "quantity" ? "result" : b.kind) +
        ":" +
        b.key +
        "}}" +
        doc.text.slice(at);
      break;
    }
    case "manuscript.binding.remove":
      if (!doc.bindings.some(b => b.key === p.key)) fail("Missing binding");
      for (const t of scan(doc.text).reverse())
        if (t.key === p.key && !["number", "cite", "placeholder"].includes(t.type))
          doc.text = doc.text.slice(0, t.at) + doc.text.slice(t.at + t.raw.length);
      doc.bindings = doc.bindings.filter(b => b.key !== p.key);
      doc.proposals = doc.proposals.filter(b => b.key !== p.key);
      break;
    case "manuscript.proposeUpdate":
    case "manuscript.acceptUpdate":
    case "manuscript.applyChangeSet":
    case "manuscript.keepPrevious":
    case "manuscript.markHistorical": {
      const keys = z
        .array(logical)
        .nonempty()
        .parse(p.keys ?? [p.key]);
      for (const key of new Set(keys)) {
        const b = doc.bindings.find(b => b.key === key) ?? fail("Missing binding");
        const next = doc.proposals.find(x => x.key === key);
        doc.proposals = doc.proposals.filter(x => x.key !== key);
        event = "ManuscriptUpdateDecided";
        if (method === "manuscript.proposeUpdate") {
          event = "ManuscriptUpdateProposed";
          doc.proposals.push(candidate(project, b));
        } else if (method === "manuscript.markHistorical") {
          b.historical = z.string().trim().min(1).parse(p.reason);
          if (status(project, b) !== "historical") conflict();
        } else if (method !== "manuscript.keepPrevious") {
          if (!next || fingerprint(candidate(project, b)) !== fingerprint(next)) conflict();
          doc.bindings[doc.bindings.indexOf(b)] = next;
        } else if (!next) conflict();
      }
      break;
    }
    default:
      fail("Unknown manuscript action");
  }
  const refs = scan(doc.text).filter(t => t.type === "cite");
  doc.sources = Object.fromEntries(
    refs
      .filter(t => t.type === "cite" && byKey.has(t.key))
      .map(t => [t.key, doc.sources[t.key] ?? byKey.get(t.key)?.data.digest]),
  );
  return commit({ ...doc, revision }, legacy ? "ManuscriptCreated" : event, prev);
  function commit(obj: Doc, action: string, last: EventRecord | undefined) {
    const edges: Edge[] = [];
    if (legacy && !last)
      for (const f of legacy.importedFragments ?? []) edges.push({ kind: "branchedFrom", targetId: f.nodeId });
    for (const t of scan(obj.text)) {
      if (t.type === "cite") {
        const ref = events.find(e => e.data.kind === "citation" && e.data.digest === obj.sources[t.key]);
        if (ref) edges.push({ kind: "cites", targetId: ref.data.nodeId });
      } else if (t.type === "comparison" || t.type === "comparison-current") {
        const targetId = "comparison:" + t.key;
        if (events.some(e => e.type === "ComparisonSnapshotCreated" && e.data.nodeId === targetId))
          edges.push({ kind: t.type === "comparison-current" ? "binds_manuscript" : "historicalReference", targetId });
      } else if (!["number", "placeholder", "equation", "eqref"].includes(t.type)) {
        const b = obj.bindings.find(v => v.key === t.key);
        if (b)
          edges.push({
            kind: b.historical ? "historicalReference" : "binds_manuscript",
            targetId: "artifact:" + encodeURIComponent(b.attemptId) + ":" + encodeURIComponent(b.artifactId),
          });
      }
    }
    return save(action, "manuscript_fragment", obj.manuscriptId, obj, edges, last);
  }
}
function bibEntry(c: z.infer<typeof sourceInput>) {
  // A resolved entry may carry volume, pages and a publication type absent
  // from the compact editor. Never reuse it after a metadata or key edit.
  if (c.resolvedBibTeX) {
    const parsed = bib(c.resolvedBibTeX);
    const entry = parsed[0];
    const fields = ["citeKey", "title", "authors", "year", "journal", "doi", "url", "arxiv"] as const;
    if (parsed.length === 1 && entry && fields.every(k => k === "arxiv" || entry[k] === c[k])) {
      const normalized = entry.resolvedBibTeX!.trimEnd();
      return c.arxiv
        ? normalized.replace(
            /,?\s*}\s*$/,
            () => ",\n  archivePrefix={arXiv},\n  eprint={" + escapeTex(c.arxiv) + "}\n}",
          )
        : normalized;
    }
  }
  const values = {
    title: c.title,
    author: c.authors,
    year: c.year,
    journal: c.journal,
    doi: c.doi,
    url: c.url,
    eprint: c.arxiv,
    archivePrefix: c.arxiv ? "arXiv" : "",
  };
  const fields = Object.entries(values)
    .filter(([, v]) => v)
    .map(([k, v]) => "  " + k + "={" + escapeTex(v) + "}");
  return "@" + (c.journal ? "article" : "misc") + "{" + c.citeKey + ",\n" + fields.join(",\n") + "\n}";
}
function references(project: Project, sources: Record<string, string>) {
  return Object.values(sources).map(h => JSON.parse(project.bytes(h).toString()));
}
function linkedAssets(
  project: Project,
  view: Doc & {
    resolved: { key: string; type: string; value: string; raw: string }[];
  },
) {
  const keys = new Set(
    view.resolved.filter(t => ["figure", "table", "result"].includes(t.type) && t.raw !== t.value).map(t => t.key),
  );
  const order = new Map(Array.from(keys, (key, i) => [key, i] as const));
  return paperAssets(
    project,
    view.bindings.filter(b => keys.has(b.key)).sort((a, b) => order.get(a.key)! - order.get(b.key)!),
    view.language === "ru",
    view.template,
  );
}

// What publish() reads from the manuscript view that analyze() in paperRpc() builds.
type PaperView = Doc & {
  issues: unknown[];
  rendered: string;
  resolved: (ReturnType<typeof scan>[number] & { value: string })[];
  allowed: boolean;
};
const mdNotes = (notes: string[]) => notes.map(n => "\n\n" + n.replace(/[\\[\]*_\x60<>|#$]/g, "\\$&")).join("");
const texNotes = (notes: string[]) => notes.map(n => "\n\\par\\noindent " + escapeTex(n) + "\n").join("");
// `p` is the params of the host RPC request (see rpc-params.ts).
function publish(
  project: Project,
  view: PaperView,
  withdrawn: WithdrawnAcceptance[],
  p: RpcParams,
  compiled?: CompiledPaper,
) {
  if (!view.allowed && p.mode !== "draft")
    throw new ServiceError("CANDIDATE_INELIGIBLE", "Unresolved issues", view.issues);
  const dest = path.resolve(z.string().min(1).parse(p.dest));
  const rel = path.relative(
    fs.realpathSync(project.dir),
    path.join(fs.realpathSync(path.dirname(dest)), path.basename(dest)),
  );
  if (fs.existsSync(dest) || !(path.isAbsolute(rel) || rel.startsWith(".." + path.sep)))
    fail("Choose a new directory outside project storage");
  project.verify();
  const tmp = fs.mkdtempSync(path.join(path.dirname(dest), ".paper-"));
  const hashes: Record<string, string> = {};
  function write(name: string, s: string) {
    fs.writeFileSync(path.join(tmp, name), s);
    hashes[name] = digest(s);
  }
  try {
    const prefix = p.mode === "draft" ? "DRAFT — " + view.issues.length + " unresolved\n\n" : "";
    const assets = new Map<string, string>();
    function asset(hash: string, extension: string) {
      const name = "asset-" + hash + "." + extension;
      if (!hashes[name]) {
        project.copyObject(hash, path.join(tmp, name));
        hashes[name] = hash;
      }
      return name;
    }
    for (const token of view.resolved) {
      if ((token.type === "comparison" || token.type === "comparison-current") && token.value !== token.raw) {
        assets.set(token.key, asset(token.key, "json"));
      }
    }
    for (const b of view.bindings) {
      // A citation can have the key of a binding, and its value differs from the source text when its page is translated.
      if (!view.resolved.some(r => r.type !== "cite" && r.key === b.key && r.value !== r.raw)) continue;
      const a = project.results.get(b.attemptId)?.artifacts.find(x => x.artifactId === b.artifactId);
      if (!a || a.digest !== b.artifactDigest) continue;
      if (a.kind === "figure") {
        assets.set(
          b.key,
          asset(
            a.digest,
            a.mediaType === "image/svg+xml"
              ? "svg"
              : a.mediaType === "image/png"
                ? "png"
                : a.mediaType === "image/jpeg"
                  ? "jpg"
                  : "webp",
          ),
        );
        if (a.seriesDigest) asset(a.seriesDigest, "json");
      }
      if (a.kind === "table") {
        assets.set(b.key, asset(a.digest, a.blocks ? "json" : a.format === "csv" ? "csv" : "json"));
        for (const block of a.blocks ?? []) asset(block.digest, "csv");
      }
    }
    let markdown = view.text;
    for (const token of [...view.resolved].reverse()) {
      const name = ["equation", "eqref", "number", "cite", "placeholder"].includes(token.type)
        ? undefined
        : assets.get(token.key);
      const label = String(token.value).replace(/[\[\]]/g, "");
      const value =
        name && token.value !== token.raw
          ? (token.type === "figure" ? "!" : "") + "[" + label + "](" + name + ")"
          : token.value;
      markdown = markdown.slice(0, token.at) + value + markdown.slice(token.at + token.raw.length);
    }
    const notes = withdrawn.map(w => withdrawalNote(w, view.language === "ru"));
    write("manuscript.md", prefix + "# " + view.title + "\n\n" + markdown + mdNotes(notes));
    write(
      "manuscript.tex",
      paperTex(
        { ...view, text: view.rendered },
        prefix,
        references(project, view.sources),
        linkedAssets(project, view) + texNotes(notes),
      ),
    );
    if (compiled) {
      if (compiled.sourceDigest !== hashes["manuscript.tex"]) conflict();
      if (!compiled.bytes.subarray(0, 5).equals(Buffer.from("%PDF-")) || digest(compiled.bytes) !== compiled.hash)
        fail("Invalid compiled PDF");
      fs.writeFileSync(path.join(tmp, "manuscript.pdf"), compiled.bytes);
      hashes["manuscript.pdf"] = compiled.hash;
    }
    write(
      "references.bib",
      Object.values<string>(view.sources)
        .map(h => bibEntry(JSON.parse(project.bytes(h).toString())))
        .join("\n"),
    );
    write("integrity-report.json", JSON.stringify(view.issues, null, 2));
    write(
      "provenance.json",
      JSON.stringify(
        {
          projectId: project.projectId,
          sequence: project.events.length,
          document: view,
          ...(withdrawn.length ? { withdrawnAcceptances: withdrawn } : {}),
          assets: Object.fromEntries(assets),
          tex: compiled && {
            ...compiled.kit,
            sourceDigest: compiled.sourceDigest,
            pdfDigest: compiled.hash,
          },
          hashes,
        },
        null,
        2,
      ),
    );
    write("export-report.json", JSON.stringify({ hashes }, null, 2));
    fs.writeFileSync(
      path.join(tmp, "checksums.sha256"),
      Object.entries(hashes)
        .map(([name, h]) => h + "  " + name)
        .join("\n"),
    );
    verifyPublication(tmp, hashes);
    fs.renameSync(tmp, dest);
    return { dest, hashes };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
