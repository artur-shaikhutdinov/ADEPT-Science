import {
  skillPolicyChangeSchema,
  skillCopyEventSchema,
  type SkillPolicies,
  type RecordedSkillPolicy,
  type SkillCopyReceipt,
} from "../../contracts/src/browser.ts";
import type { SkillPin, SkillRevision } from "../../contracts/src/browser.ts";
import { skillPinChangeSchema, type EventRecord, type RecordedSkillPin } from "../../contracts/src/browser.ts";

export function recordedSkillPin(event: EventRecord): RecordedSkillPin {
  if (event.type !== "SkillPinned") throw new Error("Expected SkillPinned");
  const { pin } = skillPinChangeSchema.parse(event.data);
  return { pin, eventId: event.eventId, seq: event.seq };
}

export function currentSkillPins(events: readonly EventRecord[]) {
  const pins = new Map<string, RecordedSkillPin>();
  for (const event of events) {
    if (event.type !== "SkillPinned") continue;
    const record = recordedSkillPin(event);
    pins.set(record.pin.skillId, record);
  }
  return pins;
}

// Rebuild exclusively from the journal. Local trust and paths are never portable.
export function transferredSkills(events: readonly EventRecord[]) {
  const active = currentSkillPins(events);
  const copies = new Map(currentSkillPolicies(events).copies.map(c => [c.pinEventId, c]));
  return events
    .filter(e => e.type === "SkillPinned")
    .map(e => {
      const { pin, eventId } = recordedSkillPin(e);
      const copy = copies.get(eventId);
      return {
        pin,
        eventId,
        active: active.get(pin.skillId)?.eventId === eventId,
        files: copy?.fileCount ?? 0,
        bytes: copy?.bytes ?? 0,
        distribution: copy ? "archived" : pin.sourceId === "builtin" ? "bundled" : "reference",
        requires:
          pin.sourceId === "builtin" ? ["matching-runtime", "local-approval"] : ["matching-source", "local-approval"],
      };
    });
}

export interface SkillPolicy {
  priority: readonly string[];
  mandatory?: SkillPin;
  allowCopy: boolean;
}
export type SkillSelection =
  | { state: "missing" | "pinned-unavailable" | "policy-conflict" | "ambiguous" }
  | { state: "choose"; choices: SkillRevision[] }
  | { state: "confirm" | "pinned"; revision: SkillRevision };

export function sameRevision(a: SkillPin, b: SkillPin) {
  return a.sourceId === b.sourceId && a.skillId === b.skillId && a.version === b.version && a.digest === b.digest;
}

// Selection never authorizes execution. Trust and distribution are separate decisions.
export function selectSkill(
  skillId: string,
  catalog: readonly SkillRevision[],
  policy: SkillPolicy,
  pin?: SkillPin,
): SkillSelection {
  const candidates = catalog.filter(s => s.skillId === skillId);
  if (
    (policy.mandatory && policy.mandatory.skillId !== skillId) ||
    (pin && pin.skillId !== skillId) ||
    (policy.mandatory && pin && !sameRevision(policy.mandatory, pin))
  )
    return { state: "policy-conflict" };
  const required = policy.mandatory ?? pin;
  if (required) {
    const matches = candidates.filter(s => sameRevision(s, required));
    if (!matches.length) return { state: "pinned-unavailable" };
    if (matches.length !== 1) return { state: "ambiguous" };
    return { state: pin ? "pinned" : "confirm", revision: matches[0] };
  }
  if (!candidates.length) return { state: "missing" };
  for (const source of policy.priority) {
    const matches = candidates.filter(s => s.sourceId === source);
    if (matches.length > 1) return { state: "choose", choices: matches };
    if (matches.length === 1) return { state: "confirm", revision: matches[0] };
  }
  return candidates.length === 1
    ? { state: "confirm", revision: candidates[0] }
    : { state: "choose", choices: candidates };
}

export function allowSkillCopy(revision: SkillRevision, policy: SkillPolicy, consent?: SkillPin) {
  return (
    policy.allowCopy &&
    revision.libraryAllowsCopy !== false &&
    revision.manifest.distribution === "copy-permitted" &&
    !!consent &&
    sameRevision(consent, revision)
  );
}
export function currentSkillPolicies(events: readonly EventRecord[]): SkillPolicies {
  const policies = new Map<string, RecordedSkillPolicy>();
  const copies: SkillCopyReceipt[] = [];
  for (const e of events) {
    if (e.type === "SkillPolicyChanged") {
      const { skillId, priority, mandatoryPinEventId, allowCopy } = skillPolicyChangeSchema.parse(e.data);
      policies.set(skillId, { skillId, priority, mandatoryPinEventId, allowCopy, eventId: e.eventId });
    }
    if (e.type === "SkillCopied") copies.push(copyReceipt(e));
  }
  return { policies: [...policies.values()], copies };
}
export function copyReceipt(e: EventRecord): SkillCopyReceipt {
  const { pinEventId, files } = skillCopyEventSchema.parse(e.data);
  return { pinEventId, eventId: e.eventId, fileCount: files.length, bytes: files.reduce((sum, f) => sum + f.size, 0) };
}

function transferState(revision: SkillRevision, rules: SkillPolicies) {
  if (revision.sourceId === "builtin") return "bundled";
  if (revision.libraryAllowsCopy === false || revision.manifest.distribution !== "copy-permitted") return "restricted";
  return rules.policies.find(p => p.skillId === revision.skillId)?.allowCopy ? "needsConsent" : "reference";
}

// A portable snapshot preserves evidence. It confers no authority to execute the copied files.
export function skillPortability(
  catalog: readonly SkillRevision[],
  pins: readonly RecordedSkillPin[],
  rules: SkillPolicies,
) {
  const current = pins.map(({ eventId, pin }) => {
    const revision = catalog.find(s => sameRevision(s, pin));
    const copy = rules.copies.find(c => c.pinEventId === eventId);
    const status = copy ? "archived" : revision ? transferState(revision, rules) : "missing";
    return {
      pin,
      eventId,
      status,
      sourceAvailable: !!revision,
      fileCount: copy?.fileCount ?? revision?.files.length,
      bytes: copy?.bytes ?? revision?.files.reduce((n, f) => n + f.size, 0),
    } as const;
  });
  const candidates = catalog
    .filter(s => !pins.some(p => sameRevision(s, p.pin)))
    .map(revision => {
      const { sourceId, skillId, version, digest, files } = revision;
      return {
        pin: { sourceId, skillId, version, digest },
        status: transferState(revision, rules),
        fileCount: files.length,
        bytes: files.reduce((n, f) => n + f.size, 0),
        locked: !!rules.policies.find(p => p.skillId === skillId)?.mandatoryPinEventId,
      } as const;
    });
  const historicalCopies = rules.copies.filter(c => !pins.some(p => p.eventId === c.pinEventId));
  return { current, candidates, historicalCopies, recordedBytes: rules.copies.reduce((n, c) => n + c.bytes, 0) };
}
