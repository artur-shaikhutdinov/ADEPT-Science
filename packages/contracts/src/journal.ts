export type Command = {
  requestId: string;
  type: string;
  data: Record<string, unknown>;
};

export type EventRecord = Command & { seq: number; fingerprint: string } & {
  schema: 2;
  projectId: string;
  eventId: string;
  actor: string;
  ts?: string;
  checksum: string;
};

export type JournalFormat = "segmented" | "per-file";

export const publicationEvents = [
  "ManuscriptCreated",
  "ManuscriptRevisionCommitted",
  "ManuscriptArchived",
  "ManuscriptRestored",
  "ManuscriptUpdateProposed",
  "ManuscriptUpdateDecided",
  "CitationRevisionRecorded",
  "CitationReadingConfirmed",
  "PublicationExported",
  "ComparisonSnapshotCreated",
  "ResearchBranchCreated",
  "LibraryAttachmentRegistered",
];
