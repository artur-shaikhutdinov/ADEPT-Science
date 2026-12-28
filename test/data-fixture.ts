// A host with one project and two clients of it, and the resources that the data methods read: datasets and results. All
// of it is seeded through the journal, so nothing has to be imported or calculated first.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { HostClient } from "../apps/server/src/index.ts";
import type { RpcResult } from "../apps/server/src/rpc-params.ts";
import { canonical, digest, type ServiceError, type TypedArtifactRef } from "../packages/contracts/src/index.ts";
import { InMemoryKeychainBackend, type ProbeEnv } from "../packages/harness/src/index.ts";
import type { Project } from "../packages/storage/src/index.ts";
import { rpcHost, type Meta, type TestContext } from "./rpc-fixture.ts";

export type Client = {
  name: string;
  /** Sends a request for the first project, or for the one in `meta`. */
  call: (method: string, params?: object, meta?: Meta) => Promise<RpcResult>;
  /** The code and the message of a request that must fail. */
  refused: (method: string, params?: object, meta?: Meta) => Promise<[code: string, message: string]>;
};

/** A host with the project that `seed` fills, one client over IPC and one over WebSocket. */
export async function dataHost(t: TestContext, seed: (project: Project) => void = () => {}) {
  const noAgents: ProbeEnv = {};
  const host = await rpcHost(t, seed, noAgents, { keychain: new InMemoryKeychainBackend() });
  const connect = async (transport: "ipc" | "ws"): Promise<Client> => {
    const { client } = await HostClient.connect({ hostDir: path.join(host.base, "host"), transport });
    t.after(() => client.close());
    const call = (method: string, params: object = {}, meta: Meta = {}) =>
      client.requestByName<RpcResult>(
        method,
        params as Record<string, unknown>,
        {
          projectId: host.projectId,
          ...meta,
        } as { projectId?: string },
      );
    const refused = (method: string, params: object = {}, meta: Meta = {}) =>
      call(method, params, meta).then(
        () => assert.fail(`${method} must fail`),
        (err: ServiceError): [string, string] => [err.failure.code, err.failure.message],
      );
    return { name: `over ${transport}`, call, refused };
  };
  const { project } = host.server.openProject(host.root);
  /** What a request can leave in the project: its files, and the number of events. */
  const written = (of: Project = project) => ({
    events: of.events.length,
    files: (fs.readdirSync(of.dir, { recursive: true, withFileTypes: true }) as fs.Dirent[])
      .filter(entry => entry.isFile())
      .map(entry => path.relative(of.dir, path.join(entry.parentPath, entry.name)))
      .sort(),
  });
  return { ...host, project, written, ipc: await connect("ipc"), ws: await connect("ws") };
}

export type Column = {
  id: string;
  type?: "number" | "string" | "datetime" | "boolean";
  unit?: string;
  semanticId?: string;
};

const tableColumns = (columns: Column[]) =>
  columns.map(column => ({ label: column.id, type: "number" as const, nullable: false, ...column }));

/** Commits a dataset as an import does, and returns the reference to it. `external` stays outside the project. */
export function seedDataset(project: Project, datasetId: string, cols: Column[], csv: string, external = false) {
  const columns = tableColumns(cols);
  const options = { format: "csv" };
  const bytes = Buffer.from(csv);
  const hash = external ? digest(bytes) : project.put(bytes);
  const revision = project.events.filter(e => e.data.label === datasetId).length + 1;
  const schemaDigest = digest(canonical({ columns, options }));
  project.commit({
    requestId: `${datasetId}/${revision}`,
    type: revision > 1 ? "DatasetRevisionAdded" : "DatasetRegistered",
    data: {
      kind: "dataset",
      nodeId: `ep:dataset:${datasetId}:${revision}`,
      label: datasetId,
      digest: hash,
      edges: [],
      data: {
        datasetId,
        revision,
        digest: hash,
        bytes: bytes.length,
        columns,
        options,
        schemaDigest,
        packaged: !external,
        label: datasetId,
        author: "",
        method: "",
        license: "",
        source: "",
        createdAt: "2026-12-26T00:00:00.000Z",
        rowCount: csv.trim().split("\n").length - 1,
        validated: true,
      },
    },
  });
  return { projectId: project.projectId, datasetId, revision, digest: hash, schemaDigest, kind: "table" };
}

/** Commits a result with these artifacts, and returns the reference to each by its ID. */
export function seedResult(project: Project, attempt: string, artifacts: TypedArtifactRef[], passed = true) {
  const source = project.put(Buffer.from("solver"));
  const environment = project.json({ runtime: "test" });
  const target = project.json({ k: 4 });
  project.commit({ requestId: `${attempt}/target`, type: "TargetChanged", data: { target } });
  project.commit({
    requestId: `${attempt}/run`,
    type: "RunRequested",
    data: { attempt, target, source, environment },
  });
  project.finishV2(`${attempt}/finish`, {
    schema: 2,
    attempt: { attemptId: attempt, inputRevision: target, source, environment },
    bindingId: "oscillator.period",
    sourceDigest: source,
    environmentDigest: environment,
    inputDigests: {},
    primaryArtifactId: artifacts[0].artifactId,
    artifacts,
    execution: {
      engineId: "adept.script.node",
      engineVersion: process.version,
      entrypoint: "fixture.mjs",
      sourceDigest: source,
      environmentDigest: environment,
    },
    reproducibility: {
      criterion: "numerical",
      atol: 1e-9,
      rtol: 1e-9,
      conditions: ["deterministic_local"],
      environmentDigest: environment,
      seeds: {},
      knownNondeterminism: [],
    },
    checks: [{ name: "reference", criterion: "absolute error", observed: 0, passed }],
  });
  return Object.fromEntries(
    artifacts.map(a => [
      a.artifactId,
      {
        projectId: project.projectId,
        attemptId: attempt,
        artifactId: a.artifactId,
        inputRevision: target,
        digest: a.digest,
        kind: a.kind,
      },
    ]),
  );
}

export const quantity = (
  project: Project,
  artifactId: string,
  value: number | null,
  semanticId?: string,
): TypedArtifactRef => ({
  artifactSchemaVersion: 2,
  artifactId,
  kind: "quantity",
  label: artifactId,
  unit: "s",
  value,
  ...(value === null ? { missingReason: "not measured" } : {}),
  ...(semanticId ? { semanticId } : {}),
  digest: project.json({ artifactId, value }),
});

/** A table of numbers, as a run or a calibration makes it. */
export const table = (project: Project, artifactId: string, columns: Column[], csv: string): TypedArtifactRef => ({
  artifactSchemaVersion: 2,
  artifactId,
  kind: "table",
  label: artifactId,
  mediaType: "text/csv",
  format: "csv",
  columns: tableColumns(columns),
  rowCount: csv.trim().split("\n").length - 1,
  digest: project.put(Buffer.from(csv)),
});

/** A figure with the series `data` of `y` over `t`. */
export function figure(project: Project, artifactId: string, x: number[], y: number[]): TypedArtifactRef {
  const xAxis = { semanticId: "time", label: "t", unit: "s" };
  const yAxis = { semanticId: "position", label: "y", unit: "m" };
  const series = [{ id: "data", label: "y", role: "data", x, y }];
  return {
    artifactSchemaVersion: 2,
    artifactId,
    kind: "figure",
    label: artifactId,
    mediaType: "image/svg+xml",
    origin: "numeric",
    xAxis,
    yAxis,
    digest: project.put(Buffer.from(`<svg><!--${artifactId}--></svg>`)),
    seriesDigest: project.json({ schema: "adept.plot.v1", title: artifactId, xAxis, yAxis, series }),
  };
}
