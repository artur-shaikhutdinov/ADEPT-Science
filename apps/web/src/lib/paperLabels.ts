import type { MessageKey, Translate } from "../i18n/index.ts";

type Labels = Record<string, MessageKey>;
/** The text for a code of the host. A code without a text is shown as it is, so nothing disappears. */
const label = (t: Translate, labels: Labels, code: string) => (Object.hasOwn(labels, code) ? t(labels[code]!) : code);

const BINDING: Labels = {
  current: "binding.current",
  stale: "binding.stale",
  candidate_pending: "binding.candidatePending",
  failed_checks: "binding.failedChecks",
  update_available: "binding.updateAvailable",
  missing_source: "binding.missingSource",
  unresolved: "binding.unresolved",
  proposal_pending: "binding.proposalPending",
  unverified_proof: "binding.unverifiedProof",
  historical: "binding.historical",
};
/** The state of a result that a manuscript refers to. */
export const bindingStatus = (t: Translate, status: string) => label(t, BINDING, status);

// A side of an A/B snapshot can belong to a project that is not open; a snapshot can also have no result to follow.
const SNAPSHOT: Labels = {
  ...BINDING,
  missing_source: "snapshot.projectUnavailable",
  unresolved: "snapshot.unresolved",
};
export const snapshotSourceState = (t: Translate, state: string) => label(t, SNAPSHOT, state);

const ISSUE: Labels = {
  UNBOUND_NUMBER: "paper.issueUnboundNumber",
  UNREAD_SOURCE: "paper.issueUnreadSource",
  MISSING_LOCATOR: "paper.issueMissingLocator",
  UNRESOLVED_CITATION: "paper.issueUnresolvedCitation",
  CITATION_CONFLICT: "paper.issueCitationConflict",
  UNRESOLVED_BINDING: "paper.issueUnresolvedBinding",
  UNACCEPTED_RESULT: "paper.issueUnacceptedResult",
  BROKEN_REFERENCE: "paper.issueBrokenReference",
  PLACEHOLDER: "paper.issuePlaceholder",
  // The host reports a binding that is not current as an issue with its status in capitals.
  ...Object.fromEntries(Object.entries(BINDING).map(([status, key]) => [status.toUpperCase(), key])),
};
export const manuscriptIssue = (t: Translate, code: string) => label(t, ISSUE, code);

const ACTION: Labels = {
  ManuscriptCreated: "paper.actionCreated",
  ManuscriptRevisionCommitted: "paper.actionSaved",
  ManuscriptArchived: "paper.archived",
  ManuscriptRestored: "paper.actionRestored",
  ManuscriptUpdateProposed: "paper.actionProposed",
  ManuscriptUpdateDecided: "paper.actionDecided",
};
export const manuscriptAction = (t: Translate, event: string) => label(t, ACTION, event);

const FIELD: Labels = {
  title: "paper.metadataTitle",
  year: "paper.metadataYear",
  authors: "paper.metadataAuthors",
  journal: "paper.metadataJournal",
};
/** A bibliographic field; DOI and URL are the same in both languages. */
export const citationField = (t: Translate, field: string) =>
  field === "doi" || field === "url" ? field.toUpperCase() : label(t, FIELD, field);
