export type Command = {
  requestId: string;
  type: string;
  data: Record<string, unknown>;
};

/**
 * The format of one record. 3 is only for the acceptance of a candidate that has an accepted decision already (#110):
 * older builds take such an event for damage, but with a schema that they do not know they ask for an update.
 */
export type EventSchema = 2 | 3;

export type EventRecord = Command & { seq: number; fingerprint: string } & {
  schema: EventSchema;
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
