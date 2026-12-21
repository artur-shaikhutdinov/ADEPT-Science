import { Project } from "../src/storage.ts";
const [root, fail] = process.argv.slice(2);
let ready = false;
const p = new Project(root, phase => {
  if (ready && phase === fail) process.exit(73);
});
const source = p.put(Buffer.from("dummy solver")),
  target = p.json({ k: 4 }),
  environment = p.json({ runtime: "test" });
const attempt = "R1";
p.commit({ requestId: "target", type: "TargetChanged", data: { target } });
ready = fail === "intent";
p.commit({ requestId: "start", type: "RunRequested", data: { attempt, target, source, environment } });
ready = true;
p.finishV2("finish", {
  schema: 2,
  attempt: { attemptId: attempt, inputRevision: target, source, environment },
  bindingId: "oscillator.period",
  sourceDigest: source,
  environmentDigest: environment,
  inputDigests: {},
  primaryArtifactId: "T",
  artifacts: [
    {
      artifactSchemaVersion: 2,
      artifactId: "T",
      kind: "quantity",
      label: "T",
      unit: "s",
      value: Math.PI,
      digest: p.put(Buffer.from("<svg/>")),
    },
  ],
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
  checks: [{ name: "reference", criterion: "absolute error", observed: 0, passed: true }],
});
p.close();
