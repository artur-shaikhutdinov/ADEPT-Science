import path from "node:path";
import fs from "node:fs";
import { Project } from "../../../packages/storage/src/index.ts";
import {
  runOscillatorWorkflow,
  type ScienceWorkerClient,
} from "../../../packages/science/src/index.ts";
import { paperRpc } from "./paper.ts";
import { sampleCalibration } from "./data.ts";

export async function paperLab(root: string, science: ScienceWorkerClient) {
  const kind = "linked-manuscript-lab";
  const marker = "sample-project.json";
  if (fs.existsSync(root)) {
    const info = JSON.parse(
      fs.readFileSync(path.join(root, ".adept", marker), "utf8"),
    );
    if (info.kind !== kind || info.managedByHost !== true)
      throw Error("Unmanaged directory");
    return;
  }
  fs.mkdirSync(path.dirname(root), { recursive: true });
  const tmp = fs.mkdtempSync(root + "-");
  try {
    const p = new Project(tmp);
    try {
      await runOscillatorWorkflow(
        p,
        { attemptId: "R1", stiffnessNm: 4, updateTarget: true },
        science,
      );
      p.commit({
        type: "Accepted",
        requestId: "demo/accept-R1",
        data: {
          attempt: "R1",
          expectedTarget: p.target,
          expectedAccepted: null,
        },
      });
      await sampleCalibration(p);
      p.commit({
        type: "EpistemicNodeRecorded",
        requestId: "demo/hypothesis",
        data: {
          nodeId: "lab:linear",
          kind: "hypothesis",
          label: "Linear calibration",
          data: {},
          edges: [],
        },
      });
      paperRpc(
        p,
        "graph.deadEnd.record",
        {
          nodeId: "linear-end",
          title: "Linear calibration",
          reason: "The teaching data include a quadratic term.",
          from: "lab:linear",
        },
        "demo/end",
      );
      paperRpc(
        p,
        "citation.create",
        {
          citationId: "jcgm",
          expectedRevision: 0,
          source: {
            citeKey: "gum",
            title:
              "Evaluation of measurement data — Guide to the expression of uncertainty in measurement",
            authors: "JCGM",
            year: "2008",
            doi: "10.59161/JCGM100-2008E",
          },
        },
        "demo/source",
      );
      const id = { manuscriptId: "oscillation" };
      paperRpc(
        p,
        "manuscript.document.create",
        {
          ...id,
          expectedRevision: 0,
          document: {
            language: "ru",
            title: "Период колебаний · учебная рукопись",
            text: "# Модель\n\n$$T=2\\pi\\sqrt{m/k}$$\n\n# Измерения\n\nНеопределённость измерений [@gum, §5].\n\n# Результаты\n\nПериод: .\n\nПеремещение: .\n\nВыборка из таблицы: .",
          },
        },
        "demo/doc",
      );
      for (const artifactId of ["period", "trajectory", "trajectory_samples"]) {
        const doc = paperRpc(p, "manuscript.document.get", id);
        paperRpc(
          p,
          "manuscript.bind",
          {
            ...id,
            expectedRevision: doc.revision,
            baseDigest: doc.baseDigest,
            at: doc.text.indexOf(": .") + 2,
            binding: {
              key: artifactId,
              attemptId: "R1",
              artifactId,
              ...(artifactId === "period" ? { digits: 6 } : {}),
            },
          },
          "demo/" + artifactId,
        );
      }
      p.verify();
      fs.writeFileSync(
        path.join(p.dir, marker),
        JSON.stringify({ kind, managedByHost: true, schema: 1 }),
      );
    } finally {
      p.close();
    }
    fs.renameSync(tmp, root);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
