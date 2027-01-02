import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  canonical,
  digest,
  epistemicNodeRecordSchema,
  ServiceError,
  scientificTableSchema,
  type ManuscriptFragment as Fragment,
  type TypedArtifactRef,
} from "../../../packages/contracts/src/index.ts";
import { acceptanceBefore } from "../../../packages/domain/src/index.ts";
import type { Project } from "../../../packages/storage/src/index.ts";
import { field } from "../../../packages/harness/src/json-field.ts";
import type { RpcParams } from "./rpc-params.ts";
import { withdrawalNote, withdrawnAcceptance } from "./withdrawnCitations.ts";

function invalid(message: string): never {
  throw new ServiceError("INVALID_REQUEST", message);
}
function conflict(): never {
  throw new ServiceError("REVIEW_CONFLICT", "Revision or accepted evidence changed");
}
function key(value: unknown) {
  if (typeof value !== "string" || !/^[\p{L}\p{N}_.-]{1,80}$/u.test(value)) invalid("Invalid logical ID");
  return value;
}
// The params of the host RPC request (see rpc-params.ts).
type Input = RpcParams;
function records(project: Project) {
  return project.events
    .filter(e => e.type === "EpistemicNodeRecorded")
    .map(e => ({
      ...epistemicNodeRecordSchema.parse(e.data),
      seq: e.seq,
      actor: e.schema === 2 ? e.actor : null,
      at: e.schema === 2 ? e.ts : null,
      staleExplanation: project.staleExplanation(String(e.data.nodeId)),
    }));
}
function fragmentHistory(project: Project) {
  return records(project)
    .filter(e => e.kind === "manuscript_fragment" && e.nodeId.startsWith("manuscript:"))
    .map(e => ({
      ...(e.data as unknown as Fragment),
      actor: e.actor,
      at: e.at,
      nodeId: e.nodeId,
      seq: e.seq,
      staleExplanation: e.staleExplanation,
    }));
}
function describe(project: Project, id: string, artifactId: string) {
  const m = project.results.get(id);
  const a = m?.artifacts.find(a => a.artifactId === artifactId);
  if (!m || !a || !["quantity", "figure", "table"].includes(a.kind)) invalid("Unknown or unsupported artifact");
  const binding = project.bindings.get(m.bindingId);
  const receipt = binding?.reviews[id];
  const accepted = binding?.decisions[id] === "Accepted" && !!receipt;
  const current =
    binding?.accepted === id &&
    binding.target === m.attempt.inputRevision &&
    !project.staleExplanation("attempt:" + id);
  const summary = project.summary().attempts.find(r => r.id === id);
  const latestRepro = summary?.reproducibilityVerifications?.at(-1);
  const sound =
    m.checks.every(c => c.passed || c.blocking === false) &&
    !summary?.verifications?.some(c => c.blocking && !c.passed) &&
    (latestRepro === undefined || latestRepro.passed) &&
    ![...project.objections.values()].some(
      o => o.targetAttempt === id && o.severity === "blocking" && o.status === "open",
    );
  return { a, m, receipt, current, sound, valid: accepted && sound, binding };
}
function render(a: TypedArtifactRef) {
  if (a.kind !== "quantity") return a.label + " [" + a.digest.slice(0, 12) + "]";
  if (a.value == null) invalid("No quantity value");
  const uncertainty = a.uncertaintyGUM ?? a.uncertaintyMC;
  return String(a.value) + (uncertainty == null ? "" : " ± " + uncertainty) + " " + a.unit;
}
/** What a fragment that is marked as historical relied on. It keeps that when the acceptance is withdrawn (#110). */
function historicalAcceptance(project: Project, f: Fragment & { seq?: number }) {
  if (!f.historical || f.seq === undefined) return undefined;
  return acceptanceBefore(project.bindings.get(f.bindingId), f.attemptId, f.seq);
}
function status(project: Project, f: Fragment & { seq?: number }) {
  const { valid, sound, current, binding, a } = describe(project, f.attemptId, f.artifactId);
  if (!(valid || (sound && historicalAcceptance(project, f))) || f.artifactDigest !== a.digest) return "unresolved";
  if (f.historical) return "historical";
  // A valid artifact has an accepted decision, so its binding exists.
  if (binding?.accepted !== f.attemptId) return "update_available";
  return current ? "current" : "stale";
}
export function currentFragments(project: Project) {
  const heads = new Map(fragmentHistory(project).map(f => [f.fragmentId, f]));
  return [...heads.values()].map(f => ({ ...f, status: status(project, f) }));
}
export function researchRpc(project: Project, method: string, p: Input, requestId?: string) {
  project.assertHealthy();
  const graph = project.graphSnapshot();
  const nodes = new Map(graph.nodes.map(n => [n.id, n]));
  const history = records(project);
  const fingerprint = digest(canonical({ method, p }));
  const replay = project.events.find(e => e.requestId === requestId);
  // The request ID of a change, and the result of its first run if this request is a replay.
  function mutation() {
    if (!requestId) invalid("requestId required");
    if (replay && field(replay.data.data, "commandDigest") !== fingerprint)
      throw new ServiceError("REQUEST_ID_REUSED", "Different request");
    return { id: requestId, prior: replay?.data };
  }
  if (method.startsWith("graph.epistemic.")) {
    const list = history
      .filter(e => !p.kind || e.kind === p.kind)
      .filter(e => !p.bindingId || e.data.bindingId === p.bindingId)
      .map(e => ({ ...e, freshness: nodes.get(e.nodeId)?.freshness }));
    if (method === "graph.epistemic.list") return list.filter(e => !p.freshness || e.freshness === p.freshness);
    if (
      typeof p.nodeId === "string" &&
      p.nodeId.includes(":") &&
      (method === "graph.epistemic.get" || method === "graph.epistemic.history")
    ) {
      const exact = list.find(e => e.nodeId === p.nodeId) ?? invalid("Unknown node");
      if (method === "graph.epistemic.get") return exact;
      return list.filter(
        e =>
          e.kind === exact.kind &&
          (exact.data.logicalId
            ? e.data.logicalId === exact.data.logicalId
            : e.data.fragmentId === exact.data.fragmentId),
      );
    }
    const id = key(p.nodeId);
    const revisions = list.filter(e => e.data.logicalId === id || e.nodeId === id);
    if (method === "graph.epistemic.history") return revisions;
    if (method === "graph.epistemic.get") return revisions.at(-1) ?? invalid("Unknown node");
    if (method !== "graph.epistemic.record") invalid("Unknown graph method");
    const { id: changeId, prior } = mutation();
    if (prior) return prior;
    const previous = history.filter(e => e.data.logicalId === id);
    const last = previous.at(-1);
    if ((p.expectedRevision ?? 0) !== previous.length || (last && last.kind !== p.kind)) conflict();
    if (p.kind === "manuscript_fragment") invalid("Use manuscript.bind");
    const edges = z
      .array(
        z.strictObject({
          targetId: z.string(),
          kind: z.enum(["dependsOn", "cites", "derivedFrom", "supports", "contradicts"]),
        }),
      )
      .parse(p.edges ?? []);
    if (edges.some(e => !nodes.has(e.targetId))) invalid("Unknown dependency");
    const data = { ...p.data, logicalId: id, revision: previous.length + 1, commandDigest: fingerprint };
    const record = epistemicNodeRecordSchema.parse({
      nodeId: "ep:" + id + ":" + data.revision,
      kind: p.kind,
      label: p.label,
      data,
      digest: project.json(data),
      edges: last ? [...edges, { kind: "supersedes", targetId: last.nodeId }] : edges,
    });
    project.recordEpistemicNode(changeId, record);
    return record;
  }
  const heads = currentFragments(project);
  if (method === "manuscript.list") return heads;
  if (method === "manuscript.export.preview" || method === "manuscript.export")
    return exportDocument(project, heads, p, method.endsWith("preview"));
  const id = key(p.fragmentId);
  const prev = heads.find(f => f.fragmentId === id);
  if (method === "manuscript.history") return fragmentHistory(project).filter(f => f.fragmentId === id);
  if (method === "manuscript.get") return prev ?? invalid("Unknown fragment");
  const { id: changeId, prior } = mutation();
  if (prior) return prior;
  if ((p.expectedRevision ?? 0) !== (prev?.revision ?? 0)) conflict();
  const revision = (prev?.revision ?? 0) + 1;
  function bind(attemptId: string, artifactId: string, template: string, historical = false): Fragment {
    const { a, m, current, valid } = describe(project, attemptId, artifactId);
    if (!valid || (!historical && !current))
      throw new ServiceError("CANDIDATE_INELIGIBLE", "Accepted, eligible result required");
    if (typeof template !== "string" || template.length > 32000 || template.split("{{result}}").length !== 2)
      invalid("Expected one {{result}} placeholder");
    return {
      fragmentId: id,
      revision,
      label: String(p.label ?? prev?.label ?? id),
      attemptId,
      artifactId,
      bindingId: m.bindingId,
      template,
      text: template.replace("{{result}}", () => render(a)),
      historical,
      artifactDigest: a.digest,
      manifestDigest: digest(canonical(m)),
      action: method,
    };
  }
  let next: Fragment;
  if (method === "manuscript.bind") {
    if (prev) conflict();
    next = bind(p.attemptId, p.artifactId, p.template ?? "{{result}}", p.historical === true);
  } else {
    if (!prev) invalid("Unknown fragment");
    const { status: _, actor, seq, at, nodeId, staleExplanation, proposal, ...base } = prev;
    next = { ...base, revision, action: method };
    switch (method) {
      case "manuscript.proposeUpdate": {
        const target = project.bindings.get(prev.bindingId)?.accepted;
        if (!target || target === prev.attemptId) conflict();
        const proposal = bind(target, p.artifactId ?? prev.artifactId, p.template ?? prev.template);
        const old = describe(project, prev.attemptId, prev.artifactId).a,
          newArt = describe(project, target, proposal.artifactId).a;
        if (old.kind !== newArt.kind || (old.semanticId ?? old.artifactId) !== (newArt.semanticId ?? newArt.artifactId))
          conflict();
        next.proposal = proposal;
        break;
      }
      case "manuscript.acceptUpdate":
        if (!proposal || status(project, proposal) !== "current") conflict();
        next = { ...proposal, revision, action: method };
        break;
      case "manuscript.keepPrevious":
        break;
      case "manuscript.markHistorical":
        next = bind(prev.attemptId, prev.artifactId, p.template ?? prev.template, true);
        break;
      default:
        invalid("Unknown manuscript method");
    }
  }
  const data = {
    ...next,
    commandDigest: fingerprint,
    ...(next.proposal ? { diff: { before: next.text, after: next.proposal.text } } : {}),
  };
  const record = epistemicNodeRecordSchema.parse({
    nodeId: "manuscript:" + id + ":" + revision,
    kind: "manuscript_fragment",
    label: next.label,
    digest: project.json(data),
    data,
    edges: [
      {
        kind: "binds_manuscript",
        targetId: "artifact:" + encodeURIComponent(next.attemptId) + ":" + encodeURIComponent(next.artifactId),
      },
      ...(prev ? [{ kind: "supersedes", targetId: prev.nodeId }] : []),
    ],
  });
  project.recordEpistemicNode(changeId, record);
  return record;
}
function tex(s: string) {
  return s.replace(
    /[\\{}%$#&_~^]/g,
    c => ({ "\\": "\\textbackslash{}", "~": "\\textasciitilde{}", "^": "\\textasciicircum{}" })[c] ?? "\\" + c,
  );
}
function md(s: string) {
  return s.replace(/[\\[\]*_\x60<>|]/g, "\\$&");
}
function csv(v: unknown) {
  return '"' + String(v ?? "").replaceAll('"', '""') + '"';
}
function exportDocument(project: Project, heads: ReturnType<typeof currentFragments>, p: Input, preview: boolean) {
  const mode = p.mode ?? "final",
    format = p.format ?? "both";
  if (!["draft", "final"].includes(mode) || !["markdown", "latex", "both"].includes(format) || !heads.length)
    invalid("Invalid export or empty manuscript");
  const issues = heads
    .filter(f => !["historical", "current"].includes(f.status))
    .map(f => ({ fragmentId: f.fragmentId, status: f.status }));
  const report = {
    projectId: project.projectId,
    sequence: project.events.length,
    issues,
    mode,
    format,
    allowed: !issues.length || mode === "draft",
  };
  if (preview) return report;
  if (!report.allowed)
    throw new ServiceError("CANDIDATE_INELIGIBLE", "Resolve manuscript issues or export a draft", report);
  if (typeof p.dest !== "string" || !p.dest) invalid("Destination required");
  project.verify();
  const dest = path.resolve(p.dest);
  if (fs.existsSync(dest) || dest.startsWith(project.dir + path.sep))
    invalid("Choose a new output directory outside .adept");
  const tmp = fs.mkdtempSync(path.join(path.dirname(dest), ".manuscript-"));
  const hashes: Record<string, string> = {};
  function write(file: string, content: string | Buffer) {
    const out = path.join(tmp, file);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, content);
    hashes[file] = digest(content);
    if (digest(fs.readFileSync(out)) !== hashes[file]) throw Error("Export verification failed");
  }
  try {
    const markdown: string[] = [],
      latex = ["\\documentclass{article}", "\\usepackage{fontspec,graphicx,svg,longtable}", "\\begin{document}"];
    if (mode === "draft") {
      markdown.push("# DRAFT — " + issues.length + " unresolved");
      latex.push("\\section*{DRAFT — " + issues.length + " unresolved}");
    }
    const fragments = heads.map(f => {
      const { a, m, receipt: inForce } = describe(project, f.attemptId, f.artifactId);
      const relied = historicalAcceptance(project, f);
      const receipt = relied ? project.receipt(project.projectId, relied.requestId) : inForce;
      const withdrawn = withdrawnAcceptance(project, f, relied?.eventId);
      const note = withdrawn ? "\n\n" + withdrawalNote(withdrawn) : "";
      const prefix = f.status === "current" ? "" : "[" + f.status + " · " + f.attemptId + "] ";
      const [before, after] = f.template.split("{{result}}");
      const name = "a-" + a.digest + "-" + f.seq;
      const asset = project.bytes(a.digest);
      let body = md(render(a)),
        bodyTex = tex(render(a));
      const files: string[] = [];
      function assetFile(file: string, content: string | Buffer) {
        write(file, content);
        files.push(file);
        return file;
      }
      if (a.kind === "figure") {
        const ext = { "image/svg+xml": "svg", "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" }[
          a.mediaType
        ];
        const file = assetFile("figures/" + name + "." + ext, asset);
        if (a.seriesDigest) assetFile("data/" + name + ".json", project.bytes(a.seriesDigest));
        body = "![" + md(a.label) + "](" + file + ")";
        const image =
          ext === "svg"
            ? "\\includesvg[width=\\linewidth]{" + file.slice(0, -4) + "}"
            : ext === "webp"
              ? "\\texttt{" + file + "}"
              : "\\includegraphics[width=\\linewidth]{" + file + "}";
        bodyTex =
          "\n\\begin{figure}\\centering " +
          image +
          "\\caption{" +
          tex(a.label) +
          "}\\label{fig:" +
          f.seq +
          "}\\end{figure}\n";
      } else if (a.kind === "table") {
        if (a.format === "json") {
          const t = scientificTableSchema.parse(JSON.parse(asset.toString()));
          const rows = [t.columns.map(c => c.label + (c.unit ? " [" + c.unit + "]" : "")), ...t.rows];
          const file = assetFile("tables/" + name + ".csv", rows.map(r => r.map(csv).join(",")).join("\r\n"));
          body = "[" + md(a.label) + "](" + file + ")";
          bodyTex =
            "\n\\begin{longtable}{" +
            "l".repeat(t.columns.length) +
            "}\\caption{" +
            tex(a.label) +
            "}\\label{tab:" +
            f.seq +
            "}\\\\\n" +
            rows.map(r => r.map(v => tex(String(v ?? ""))).join(" & ") + "\\\\").join("\n") +
            "\n\\end{longtable}\n";
        } else {
          const file = assetFile("tables/" + name + "." + a.format, asset);
          body = "[" + md(a.label) + "](" + file + ")";
          bodyTex = "\\texttt{" + file + "}";
        }
      } else
        assetFile(
          "data/" + name + ".json",
          canonical({
            value: a.kind === "quantity" ? a.value : null,
            unit: a.kind === "quantity" ? a.unit : null,
          }),
        );
      markdown.push("<!-- " + f.nodeId + " -->\n" + md(prefix + before) + body + md(after + note));
      latex.push("% " + f.nodeId + "\n" + tex(prefix + before) + bodyTex + tex(after + note) + "\\par");
      return {
        ...f,
        files,
        receipt,
        ...(withdrawn ? { withdrawal: withdrawn.withdrawal } : {}),
        sourceDigest: m.sourceDigest,
        environmentDigest: m.environmentDigest,
        inputDigests: m.inputDigests,
        checks: m.checks,
        history: fragmentHistory(project)
          .filter(r => r.fragmentId === f.fragmentId)
          .map(({ revision, actor, at, action, attemptId, artifactDigest }) => ({
            revision,
            actor,
            at,
            action,
            attemptId,
            artifactDigest,
          })),
      };
    });
    if (format !== "latex") write("manuscript.md", markdown.join("\n\n"));
    if (format !== "markdown") write("manuscript.tex", [...latex, "\\end{document}"].join("\n\n"));
    write("provenance.json", JSON.stringify({ ...report, fragments, hashes }, null, 2));
    write("export-report.json", JSON.stringify({ ...report, hashes }, null, 2));
    if (fs.existsSync(dest)) conflict();
    fs.renameSync(tmp, dest);
    return { ...report, dest, hashes };
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { recursive: true });
  }
}
