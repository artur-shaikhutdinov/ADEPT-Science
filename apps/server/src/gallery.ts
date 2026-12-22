import { Project } from "../../../packages/storage/src/index.ts";
import { ScienceWorkerClient } from "../../../packages/science/src/index.ts";
import type { TypedArtifactRef } from "../../../packages/contracts/src/index.ts";
import fs from "node:fs";
import path from "node:path";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type Filled = "artifactSchemaVersion" | "artifactId" | "label" | "digest";
type Defaults = { artifactId?: string; label?: string; digest?: string };
type CustomArtifact = Extract<TypedArtifactRef, { kind: "custom" }>;
// An artifact of a teaching example: add() fills in the fields that every artifact has, and a JSON media type.
type GalleryItem =
  | (DistributiveOmit<Exclude<TypedArtifactRef, CustomArtifact>, Filled> & Defaults)
  | (Omit<CustomArtifact, Filled | "mediaType"> & Defaults & { mediaType?: string });

export async function gallery(root: string, science: ScienceWorkerClient) {
  const marker = "scientific-artifact-gallery";
  if (fs.existsSync(root)) {
    const m = JSON.parse(fs.readFileSync(path.join(root, ".adept", "sample-project.json"), "utf8"));
    if (m.kind !== marker || m.managedByHost !== true) throw Error("Unexpected sample directory");
    return;
  }
  fs.mkdirSync(path.dirname(root), { recursive: true });
  const tmp = fs.mkdtempSync(root + "-");
  try {
    const p = new Project(tmp);
    try {
      const text = (s: string) => p.put(Buffer.from(s));
      const environment = p.json({ origin: "Teaching examples", version: 1 });
      function add(
        id: string,
        items: GalleryItem[],
        input: Record<string, unknown> = {},
        source = "Imported educational material",
        passed = true,
      ) {
        const bindingId = "gallery." + id.toLowerCase(),
          target = p.json({ id, ...input }),
          src = text(source);
        const artifacts = items.map((a): TypedArtifactRef => ({
          artifactSchemaVersion: 2,
          artifactId: a.kind,
          label: id,
          mediaType: "application/json",
          digest: p.json(a),
          ...a,
        }));
        p.commit({
          type: "BindingTargetChanged",
          requestId: id + "/target",
          data: { bindingId, target },
        });
        p.commit({
          type: "RunRequested",
          requestId: id + "/run",
          data: { attempt: id, bindingId, target, source: src, environment },
        });
        p.finishV2(id, {
          schema: 2,
          bindingId,
          attempt: {
            attemptId: id,
            inputRevision: target,
            source: src,
            environment,
          },
          sourceDigest: src,
          environmentDigest: environment,
          inputDigests: { target },
          artifacts,
          primaryArtifactId: artifacts[0].artifactId,
          metadata: {
            originalManifest: { teachingExample: id },
            educational: true,
          },
          reproducibility: {
            criterion: "unavailable",
            conditions: [],
            seeds: {},
            knownNondeterminism: [],
            environmentDigest: environment,
          },
          checks: [
            {
              name: "Teaching fixture",
              criterion: "example complete, no declared proof blockers",
              observed: passed ? "complete" : "blocked",
              passed,
              blocking: true,
            },
          ],
        });
      }
      for (const i of [1, 2]) {
        const input: Parameters<ScienceWorkerClient["propagateUncertainty"]>[0] = {
          formula: "V / I",
          inputs: [
            {
              name: "V",
              value: 10,
              uncertainty: 0.2,
              unit: "volt",
              type: "A",
              dof: 9,
              distribution: "normal",
            },
            {
              name: "I",
              value: 2,
              uncertainty: 0.05,
              unit: "ampere",
              type: "B",
              distribution: "normal",
            },
          ],
          correlations: [{ left: "V", right: "I", r: i === 1 ? 0 : 0.6 }],
          outputUnit: "ohm",
          coverageProbability: 0.95,
          monteCarloSamples: 25000,
          seed: 123,
        };
        const result = await science.propagateUncertainty(input);
        const {
          value,
          unit,
          uncertaintyGUM,
          uncertaintyMC,
          intervalLow,
          intervalHigh,
          coverageProbability,
          coverageFactor,
          effectiveDof,
        } = result;
        // V / I in volt and ampere has a unit; a quantity artifact without one would fail the manifest check anyway.
        if (unit === null) throw Error("Uncertainty sample has no output unit");
        add(
          "GUM" + i,
          [
            {
              kind: "quantity",
              semanticId: "resistance",
              value,
              unit,
              uncertaintyGUM,
              uncertaintyMC,
              intervalLow,
              intervalHigh,
              coverageProbability,
              coverageFactor,
              effectiveDof,
              uncertaintyBudgetDigest: p.json({
                ...result,
                correlations: input.correlations,
              }),
            },
          ],
          input,
          input.formula,
        );
        add("TEMP" + i, [
          {
            kind: "quantity",
            semanticId: "temperature",
            temperatureSemantics: "absolute",
            unit: i === 1 ? "degC" : "K",
            value: i === 1 ? 20 : 293.15,
          },
          {
            kind: "quantity",
            artifactId: "interval",
            label: "ΔT",
            semanticId: "temperature.interval",
            temperatureSemantics: "interval",
            unit: i === 1 ? "delta_degC" : "K",
            value: 10,
          },
        ]);
        for (const prefix of ["TABLE", "TIME"]) {
          const columns = ["id", "time", "x"].map((id, k) => ({
            id,
            label: id,
            type: k ? ("number" as const) : ("integer" as const),
            nullable: false,
            ...(k ? { unit: k === 1 ? "s" : "m" } : {}),
          }));
          const rows =
            i === 1
              ? [
                  [1, 0, 3],
                  [2, 1, 4],
                  [3, 3, 5],
                ]
              : [
                  [1, 0, 3],
                  [2, 0.9, 4.5],
                  [4, 1.1, 6],
                ];
          const digest = p.json({ schema: "adept.table.v1", columns, rows });
          add(prefix + i, [
            {
              kind: "table",
              format: "json",
              columns,
              rowCount: rows.length,
              digest,
            },
            ...(prefix === "TABLE"
              ? [
                  {
                    kind: "dataset_ref" as const,
                    packaged: true,
                    digest,
                    bytes: p.bytes(digest).length,
                  },
                ]
              : []),
          ]);
        }
      }
      const axis = (semanticId: string, unit: string) => ({
        semanticId,
        label: semanticId,
        unit,
      });
      const curve = (name: string, x: number[], y: number[], ml = false) =>
        p.json({
          schema: "adept.plot.v1",
          title: name,
          xAxis: axis(ml ? "epoch" : "time", ml ? "1" : "s"),
          yAxis: axis(ml ? "accuracy" : "displacement", ml ? "1" : "m"),
          series: [
            {
              id: name,
              label: name,
              x,
              y,
              role: "data",
              ...(!ml ? { yErr: x.map(() => 0.1) } : {}),
            },
          ],
        });
      add("FIG1", [
        {
          kind: "figure",
          mediaType: "image/svg+xml",
          origin: "numeric",
          xAxis: axis("time", "s"),
          yAxis: axis("displacement", "m"),
          seriesDigest: curve("x", [0, 1, 2], [1, 0, 1]),
          digest: text(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 60"><path d="M5 5L50 55L95 5" fill="none" stroke="#6290ed"/></svg>',
          ),
        },
        {
          kind: "quantity",
          artifactId: "period",
          semanticId: "oscillator.period",
          label: "T",
          unit: "s",
          value: 2,
        },
      ]);
      for (const i of [1, 2, 3]) {
        const src = [
          "",
          "theorem identity (x : Nat) : x = x := rfl",
          "theorem identity (x : Nat) : x = x := by sorry",
          "axiom extra : ∀ x : Nat, x = x\ntheorem identity (x : Nat) : x = x := extra x",
        ][i];
        const axioms = i === 1 ? [] : [i === 2 ? "sorryAx" : "extra"];
        add(
          "LEAN" + i,
          [
            {
              kind: "proof",
              theorem: "identity",
              toolchain: "Lean 4 · synthetic",
              leanVersion: "4",
              sourceDigest: text(src),
              status: i === 1 ? "verified" : "blocked",
              axioms,
              unapprovedAxioms: i === 3 ? axioms : [],
              sorryCount: Number(i === 2),
              usesNativeDecide: false,
            },
          ],
          {},
          src,
          i === 1,
        );
        const model = i === 1 ? "MLP" : "ResMLP";
        add("ML" + i, [
          {
            kind: "metrics",
            modelName: model,
            backend: "synthetic",
            device: "simulated",
            seed: 6303,
            scalars: { accuracy: 0.89 + 0.01 * i },
            hyperparameters: { epochs: 3 },
            splitDigest: p.json({ split: i === 3 ? 2 : 1 }),
            definitions: {
              accuracy: {
                id: "accuracy",
                split: "test",
                direction: "maximize",
                unit: "1",
              },
            },
            curvesDigest: curve("validation", [1, 2, 3], [0.62, 0.76, 0.85 + 0.01 * i], true),
          },
        ]);
        const display = (["markdown", "text", "json"] as const)[i - 1];
        add("CUSTOM" + i, [
          {
            kind: "custom",
            display,
            mediaType: ["", "text/markdown", "text/plain", "application/json"][i],
            digest: i === 3 ? p.json({ seed: 6303 }) : text("# Experiment\n\n$$R=U/I$$"),
          },
        ]);
      }
      const digest = text("Synthetic input");
      add("DATA1", [
        {
          kind: "dataset_ref",
          bytes: p.bytes(digest).length,
          packaged: true,
          digest,
        },
      ]);
      add("DATA2", [
        { kind: "custom", display: "json" },
        {
          kind: "dataset_ref",
          bytes: 12,
          packaged: false,
          digest: "a".repeat(64),
          externalUri: "adept:missing",
        },
      ]);
      fs.writeFileSync(
        path.join(p.dir, "sample-project.json"),
        JSON.stringify({ schema: 1, kind: marker, managedByHost: true }),
      );
      if (!p.verify().ok) throw Error("Invalid gallery");
    } finally {
      p.close();
    }
    fs.renameSync(tmp, root);
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}
