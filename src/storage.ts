import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import {bindingId, identifier, reviewCommand, ServiceError, type Receipt} from "./review.ts";
import { digest, type EventRecord, type ResultManifest, type Command } from "./contracts.ts";

type Boundary = "intent" | "object" | "event" | "index" | "ack";
type Job = { target: string; source: string; environment: string };
export function syncDir(dir: string) {
  // Windows does not expose directory fsync through node:fs. P0 tests process death.
  if (process.platform === "win32") return;
  const fd = fs.openSync(dir, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function publish(file: string, bytes: Buffer) {
  const tmp = file + "." + randomUUID() + ".tmp";
  const fd = fs.openSync(tmp, "wx", 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  syncDir(path.dirname(file));
}
function checkHash(hash: unknown): asserts hash is string {
  if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) throw Error("Invalid object digest");
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.entries(value).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([k,v]) => JSON.stringify(k) + ":" + canonical(v)).join(",") + "}";
  }
  return JSON.stringify(value);
}
export class Project {
  readonly dir: string;
  readonly projectId: string;
  readonly events: EventRecord[] = [];
  readonly jobs = new Map<string,Job>();
  readonly results = new Map<string,ResultManifest>();
  readonly decisions = new Map<string,string>();
  accepted: string | null = null;
  target = "";
  private requests = new Map<string,EventRecord>();
  private reviews = new Map<string,Receipt>();
  private needsRecovery = false;
  private lock: DatabaseSync;
  private index!: DatabaseSync;
  private boundary: (b: Boundary, kind: string)=>void;

  constructor(root: string, boundary: (b: Boundary, kind: string)=>void = ()=>{}, archiveId?: string) {
    this.dir = path.resolve(root, ".adept");
    this.boundary = boundary;
    for (const part of ["events","objects/sha256"]) fs.mkdirSync(path.join(this.dir,part), {recursive:true});
    this.lock = new DatabaseSync(path.join(this.dir,"writer.sqlite"));
    try {
      this.lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
      const identity = path.join(this.dir, "project.json");
      const meta = fs.existsSync(identity) ? JSON.parse(fs.readFileSync(identity, "utf8")) :
        {schema: 1, projectId: archiveId ?? randomUUID()};
      if (meta.schema !== 1 || typeof meta.projectId !== "string" ||
          !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(meta.projectId)) throw Error("Invalid project identity");
      this.projectId = meta.projectId;
      this.index = new DatabaseSync(path.join(this.dir,"index.sqlite"));
      this.index.exec(`CREATE TABLE IF NOT EXISTS timeline(seq INTEGER PRIMARY KEY, kind TEXT, request TEXT UNIQUE);
        CREATE TABLE IF NOT EXISTS projection(id INTEGER PRIMARY KEY CHECK(id=1), sequence INTEGER NOT NULL);
        BEGIN; DELETE FROM timeline; INSERT OR REPLACE INTO projection VALUES(1,0)`);
      for (const name of fs.readdirSync(path.join(this.dir,"events")).filter(n=>n.endsWith(".json")).sort()) {
        try {
          if (name !== this.name(this.events.length+1)) throw Error("Expected " + this.name(this.events.length+1));
          const event = JSON.parse(fs.readFileSync(path.join(this.dir,"events",name),"utf8"));
          this.validate(event);
          this.observe(event);
          this.indexEvent(event);
        } catch (error) { throw Error("Cannot replay events/" + name + ": " + (error as Error).message); }
      }
      this.index.exec("COMMIT");
      if (!fs.existsSync(identity)) publish(identity, Buffer.from(JSON.stringify(meta)));
    } catch (e) { this.index?.close(); this.lock.close(); throw e; }
  }
  close() { this.index.close(); this.lock.close(); }
  assertHealthy() {
    if (this.needsRecovery) throw new ServiceError("RECOVERY_REQUIRED", "Reopen the project to recover the committed journal");
  }
  private name(n: number) { return String(n).padStart(12,"0") + ".json"; }
  private objectFile(hash: string) { checkHash(hash); return path.join(this.dir,"objects","sha256",hash); }
  bytes(hash: string) {
    const bytes = fs.readFileSync(this.objectFile(hash));
    if (digest(bytes)!==hash) throw Error("Corrupt local object " + hash);
    return bytes;
  }
  put(bytes: Buffer) {
    const hash=digest(bytes), filename=this.objectFile(hash);
    if (fs.existsSync(filename)) this.bytes(hash); else publish(filename,bytes);
    return hash;
  }
  json(value: unknown) { return this.put(Buffer.from(canonical(value))); }
  private validate(e: EventRecord) {
    if ((e.schema!==1 && e.schema!==2) || e.seq!==this.events.length+1 || typeof e.requestId!=="string" || !e.requestId || this.requests.has(e.requestId)) throw Error("Invalid journal identity");
    if (e.schema === 2) {
      const {checksum, ...original} = e;
      if (e.projectId !== this.projectId || !e.eventId || !e.actor || digest(canonical(original)) !== checksum)
        throw Error("Invalid event identity or checksum");
    }
    const d=e.data;
    if (e.fingerprint !== digest(canonical({type:e.type,data:d}))) throw Error("Journal fingerprint mismatch");
    switch(e.type) {
      case "TargetChanged": this.bytes(String(d.target)); break;
      case "RunRequested":
        if (this.jobs.has(String(d.attempt))) throw Error("Attempt already exists");
        for (const k of ["target","source","environment"]) this.bytes(String(d[k]));
        break;
      case "ResultCommitted": {
        const m: ResultManifest=JSON.parse(this.bytes(String(d.manifest)).toString());
        const job=this.jobs.get(m.attempt.attemptId);
        if (!job || this.results.has(m.attempt.attemptId) || m.schema!==1 || job.target!==m.attempt.inputRevision || job.source!==m.attempt.source || job.environment!==m.attempt.environment) throw Error("Manifest disagrees with attempt");
        if (!Number.isFinite(m.period) || !m.checks.length || !m.checks.every(c=>typeof c.passed==="boolean" && Number.isFinite(c.observed))) throw Error("Invalid scientific result");
        this.bytes(m.artifact);
        break;
      }
      case "Accepted": case "Rejected": {
        const result=this.results.get(String(d.attempt));
        if (!result || d.expectedAccepted!==this.accepted || d.expectedTarget!==this.target || this.decisions.has(String(d.attempt))) {
          throw new ServiceError("REVIEW_CONFLICT","Review conflict", {projectId:this.projectId, bindingId,
            target:this.target, accepted:this.accepted, sequence:this.events.length, candidate:d.attempt,
            review:this.reviews.get(String(d.attempt)) ?? (result ? "pending" : null)});
        }
        if (e.type==="Accepted" && (result.attempt.inputRevision!==this.target || result.checks.some(c=>!c.passed)))
          throw new ServiceError("CANDIDATE_INELIGIBLE","Stale or failed candidate");
        break;
      }
      default: throw Error("Unknown event type " + e.type);
    }
  }
  private observe(e: EventRecord) {
    const d=e.data;
    if (e.type==="TargetChanged") this.target=String(d.target);
    if (e.type==="RunRequested") this.jobs.set(String(d.attempt), {target:String(d.target),source:String(d.source),environment:String(d.environment)});
    if (e.type==="ResultCommitted") {const m=JSON.parse(this.bytes(String(d.manifest)).toString()); this.results.set(m.attempt.attemptId,m);}
    if (e.type==="Accepted" || e.type==="Rejected") {
      this.decisions.set(String(d.attempt),e.type);
      this.reviews.set(String(d.attempt),this.toReceipt(e));
    }
    if (e.type==="Accepted") this.accepted=String(d.attempt);
    this.events.push(e); this.requests.set(e.requestId,e);
  }
  private indexEvent(e: EventRecord) {
    this.index.prepare("INSERT INTO timeline VALUES (?,?,?)").run(e.seq,e.type,e.requestId);
    this.index.prepare("UPDATE projection SET sequence=? WHERE id=1").run(e.seq);
  }
  commit(command: Command) {
    this.assertHealthy();
    const {type,data,requestId}=command;
    const fingerprint=digest(canonical({type,data}));
    const prior=this.requests.get(requestId);
    if (prior) {
      if (prior.fingerprint!==fingerprint) throw new ServiceError("REQUEST_ID_REUSED","Request identity conflict");
      return prior;
    }
    const original = {schema:2 as const, projectId:this.projectId, eventId:randomUUID(), actor:userInfo().username,
      seq:this.events.length+1,requestId,type,data,fingerprint};
    return this.append({...original, checksum:digest(canonical(original))});
  }
  private append(e: EventRecord) {
    const {type} = e;
    this.validate(e);
    try {
      publish(path.join(this.dir,"events",this.name(e.seq)),Buffer.from(JSON.stringify(e)));
      this.boundary(type==="RunRequested"?"intent":"event",type);
      this.index.exec("BEGIN");
      this.indexEvent(e);
      this.index.exec("COMMIT");
      this.observe(e);
    } catch (error) {
      this.needsRecovery=true;
      throw new ServiceError("RECOVERY_REQUIRED", "Reopen project after write failure: " + (error as Error).message);
    }
    this.boundary("index",type); this.boundary("ack",type);
    return e;
  }
  private toReceipt(e: EventRecord): Receipt {
    if (e.type!=="Accepted" && e.type!=="Rejected") throw new ServiceError("REQUEST_ID_REUSED","ID belongs to another operation");
    return {projectId:this.projectId, bindingId, requestId:e.requestId, seq:e.seq,
      eventId:e.schema===2 ? e.eventId : this.projectId+"/"+e.seq, actor:e.schema===2 ? e.actor : null,
      decision:e.type, candidate:String(e.data.attempt), ...(typeof e.data.reason==="string" ? {reason:e.data.reason} : {})};
  }
  checkProject(projectId: unknown) {
    if (projectId!==this.projectId) throw new ServiceError("PROJECT_MISMATCH","This command belongs to a different project");
  }
  review(value: unknown) {
    const r = reviewCommand(value);
    this.checkProject(r.projectId);
    return this.toReceipt(this.commit({requestId:r.requestId, type:r.decision, data:{attempt:r.candidate,
      expectedTarget:r.expectedTarget, expectedAccepted:r.expectedAccepted, ...(r.reason===undefined ? {} : {reason:r.reason})}}));
  }
  receipt(projectId: unknown, requestId: unknown) {
    this.assertHealthy();
    this.checkProject(projectId);
    if (!identifier(requestId)) throw new ServiceError("INVALID_REQUEST","Missing request ID");
    const event=this.requests.get(requestId);
    return event ? this.toReceipt(event) : null;
  }
  subscribe(projectId: unknown, after: number) {
    this.assertHealthy();
    this.checkProject(projectId);
    if (!Number.isSafeInteger(after) || after<0 || after>this.events.length)
      throw new ServiceError("INVALID_REQUEST","Cursor outside the journal");
    const events=this.events.slice(after,after+256).map(e=>e.schema===2 ? e :
      {...e,projectId:this.projectId,eventId:this.projectId+"/"+e.seq,actor:null});
    return {projectId:this.projectId, events, sequence:this.events.length};
  }
  finish(requestId: string, manifest: ResultManifest) {
    const hash=this.json(manifest);
    this.boundary("object","ResultCommitted");
    return this.commit({requestId,type:"ResultCommitted",data:{manifest:hash}});
  }
  summary() {
    this.assertHealthy();
    return {projectId:this.projectId,bindingId,sequence:this.events.length,target:this.target,accepted:this.accepted,attempts:[...this.jobs].map(([id,j])=>{
      const r=this.results.get(id);
      return {id,execution:r?"complete":"incomplete",freshness:j.target===this.target?"current":"stale",
        review:this.decisions.get(id)??(r?"pending":null),receipt:this.reviews.get(id)??null,published:this.accepted===id,
        period:r?.period,artifact:r?.artifact,checks:r?.checks};
    })};
  }
  evidence(id: string) {
    const m=this.results.get(id); if(!m) throw Error("No committed result for attempt");
    return {manifest:m, input:JSON.parse(this.bytes(m.attempt.inputRevision).toString()),
      source:this.bytes(m.attempt.source).toString(), environment:JSON.parse(this.bytes(m.attempt.environment).toString())};
  }
  archive(file: string) {
    const reachable=new Set<string>();
    for(const e of this.events) {
      if(e.type==="TargetChanged") reachable.add(String(e.data.target));
      if(e.type==="RunRequested") for(const k of ["target","source","environment"]) reachable.add(String(e.data[k]));
      if(e.type==="ResultCommitted") reachable.add(String(e.data.manifest));
    }
    for(const m of this.results.values()) reachable.add(m.artifact);
    const objects=Object.fromEntries([...reachable].map(h=>[h,this.bytes(h).toString("base64")]));
    if(fs.existsSync(file)) throw Error("Archive path already exists");
    publish(file,Buffer.from(JSON.stringify({schema:2,projectId:this.projectId,events:this.events,objects})));
  }
  static restore(archive: string, root: string) {
    if(fs.existsSync(root)) throw Error("Restore destination must be new");
    const data=JSON.parse(fs.readFileSync(archive,"utf8"));
    if((data.schema!==1 && data.schema!==2) || (data.schema===2 && typeof data.projectId!=="string") || !Array.isArray(data.events)) throw Error("Unsupported archive");
    const staging=fs.mkdtempSync(path.join(path.dirname(path.resolve(root)),".restore-"));
    try {
      const p=new Project(staging, undefined, data.schema===2 ? data.projectId : undefined);
      try {
        for(const [hash,b64] of Object.entries(data.objects)) {
          if(typeof b64!=="string" || p.put(Buffer.from(b64,"base64"))!==hash) throw Error("Invalid archived object");
        }
        for(const event of data.events) {
          p.append(event);
        }
      } finally {p.close();}
      fs.renameSync(staging,root);
    } finally {if(fs.existsSync(staging)) fs.rmSync(staging,{recursive:true,force:true});}
  }
}
