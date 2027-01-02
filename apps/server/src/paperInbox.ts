import type { Project } from "../../../packages/storage/src/index.ts";
import { publicationEvents, type InboxItem } from "../../../packages/contracts/src/index.ts";
import { paperRpc } from "./paper.ts";

const relevant = new Set([
  ...publicationEvents,
  "DatasetRevisionAdded",
  "ResultCommitted",
  "Accepted",
  "Rejected",
  "BindingDecisionWithdrawn",
  "TargetChanged",
  "BindingTargetChanged",
  "VerificationRecorded",
  "ReproducibilityVerified",
  "LeanFileChecked",
  "AdversarialReviewRecorded",
  "ObjectionDecided",
  "EpistemicNodeRecorded",
  "EpistemicEdgeRecorded",
]);
export const affectsPaperInbox = (type: string) => relevant.has(type);

function reason(code: string) {
  switch (code) {
    case "VALIDATION_FAILED":
      return "unavailable";
    case "PROPOSAL_PENDING":
      return "proposal";
    case "UPDATE_AVAILABLE":
      return "replacement";
    case "STALE":
    case "CANDIDATE_PENDING":
      return "stale";
    case "CITATION_CONFLICT":
    case "UNRESOLVED_CITATION":
    case "UNREAD_SOURCE":
    case "MISSING_LOCATOR":
      return "citation";
    default:
      return "integrity";
  }
}

const previous = new WeakMap<Project, { sequence: number; peers: string; items: InboxItem[] }>();

// Only committed revisions generate tasks. Never put source text or issue excerpts into the inbox.
export function paperInbox(
  project: Project,
  resolveProject?: (id: string) => Project | undefined,
  peers = "",
): InboxItem[] {
  const events = project.events;
  let sequence = events.length;
  while (sequence && !affectsPaperInbox(events[sequence - 1]!.type)) sequence--;
  const cached = previous.get(project);
  if (cached?.sequence === sequence && cached.peers === peers) return cached.items;
  const items: InboxItem[] = [];
  if (sequence && events.some(e => e.type === "ManuscriptCreated")) {
    const batch = {};
    const docs = new Map<string, (typeof events)[number]>();
    for (const e of events) {
      if (publicationEvents.includes(e.type) && e.data.kind === "manuscript_fragment")
        docs.set((e.data.data as { logicalId: string }).logicalId, e);
    }
    for (const [manuscriptId, head] of docs) {
      if (head.type === "ManuscriptArchived") continue;
      const title = String(head.data.label);
      const { revision } = head.data.data as { revision: number };
      const counts = new Map<string, number>();
      let view;
      try {
        view = paperRpc(project, "manuscript.validate", { manuscriptId }, undefined, undefined, batch, resolveProject);
      } catch {
        // A damaged document must not interrupt approval notifications for other projects.
        view = { issues: [{ code: "VALIDATION_FAILED" }] };
      }
      if (view.archived) continue;
      for (const { code } of view.issues) {
        const group = reason(code);
        counts.set(group, (counts.get(group) ?? 0) + 1);
      }
      for (const [group, count] of counts)
        items.push({
          kind: "manuscript",
          id: JSON.stringify([project.projectId, "paper", manuscriptId, group]),
          projectId: project.projectId,
          projectRoot: project.root,
          targetTab: "manuscript",
          targetObjectId: manuscriptId,
          summary: title,
          summaryKey: "inbox.paper." + group,
          summaryParams: { title, count },
          payload: { group, revision, count },
        });
    }
  }
  previous.set(project, { sequence, peers, items });
  return items;
}
