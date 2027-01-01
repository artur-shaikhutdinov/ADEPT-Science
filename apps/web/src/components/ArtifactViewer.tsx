import React, { useState, useEffect } from "react";
import { artifact, Table, EvidenceData, type TextPart } from "./DataTableViewer/Workbench.tsx";
import { Plot } from "./ScientificPlot/Plot.tsx";
import { RichMessageBody } from "./RichMessageBody.tsx";
import { type TypedArtifactRef, type UncertaintyReport } from "../../../../packages/contracts/src/browser.ts";
import type { AttemptEvidence, RpcResultOf } from "../../../../packages/contracts/src/index.ts";
import type { Send } from "../lib/dispatcher.ts";
import { errorText } from "../lib/errorText.ts";
import { plotOf } from "../lib/plot/plotOf.ts";
import { save } from "../lib/plot/sample.ts";
import { translate, type Locale, type Translate } from "../i18n/index.ts";

export function useLoad<T>(t: Translate, key: string, read: () => Promise<T>) {
  const [s, set] = useState<{ key: string; value?: T; error?: unknown }>();
  const [retry, again] = useState(0);
  useEffect(() => {
    let ok = true;
    set({ key });
    Promise.resolve()
      .then(read)
      .then(
        value => {
          if (ok) set({ key, value });
        },
        e => {
          if (ok) set({ key, error: e });
        },
      );
    return () => {
      ok = false;
    };
  }, [key, retry]);
  return {
    value: s?.key === key ? s.value : undefined,
    waiting:
      s?.key === key && s.error ? (
        <button role="alert" onClick={() => again(retry + 1)}>
          {errorText(t, s.error)} ↻
        </button>
      ) : (
        <span>…</span>
      ),
  };
}
export const FieldLocale = React.createContext<"en" | "ru">("en");
export function Fields({ data }: { data: Record<string, unknown> }) {
  const locale = React.useContext(FieldLocale);
  const label = (key: string) => {
    const id = "stand.field." + key;
    const name = translate(locale, id as Parameters<typeof translate>[1]);
    return name === id ? key : name;
  };
  return (
    <dl className="d-fields">
      {Object.entries(data).map(([k, v]) => (
        <React.Fragment key={k}>
          <dt title={k}>{label(k)}</dt>
          <dd>
            {v == null ? (
              "—"
            ) : typeof v === "object" ? (
              <details>
                <summary>{Array.isArray(v) ? v.length : "JSON"}</summary>
                <pre>{JSON.stringify(v, null, 2)}</pre>
              </details>
            ) : typeof v === "boolean" ? (
              label(String(v))
            ) : (
              String(v)
            )}
          </dd>
        </React.Fragment>
      ))}
    </dl>
  );
}
function TextView({ raw, display, t }: { raw: string; display?: string; t: Translate }) {
  const [original, set] = useState(false),
    [search, find] = useState(""),
    [page, jump] = useState(0);
  const lines = React.useMemo(
    () =>
      raw
        .split("\n")
        .map((l, i): [number, string] => [i + 1, l])
        .filter(([, l]) => !search || l.includes(search)),
    [raw, search],
  );
  return (
    <>
      <div className="sc-row">
        <button onClick={() => set(!original)}>{original ? t("stand.Preview") : t("stand.Original")}</button>
        <button onClick={() => save("artifact.txt", new Blob([raw]))}>{t("stand.Save")}</button>
        <input
          placeholder={t("stand.Find")}
          value={search}
          onChange={e => {
            find(e.target.value);
            jump(0);
          }}
        />
      </div>
      {!original && !search && raw.length < 262144 && display === "markdown" ? (
        <RichMessageBody t={t} text={raw} />
      ) : !original && !search && raw.length < 262144 && display === "json" ? (
        <JsonPreview raw={raw} />
      ) : (
        <>
          <pre>
            {lines
              .slice(page, page + 200)
              .map(([i, l]) => i + "  " + l)
              .join("\n")}
          </pre>
          <button
            aria-label={t("a11y.previousPage")}
            title={t("a11y.previousPage")}
            disabled={!page}
            onClick={() => jump(page - 200)}
          >
            ←
          </button>{" "}
          {page + 1} / {lines.length}{" "}
          <button
            aria-label={t("a11y.nextPage")}
            title={t("a11y.nextPage")}
            disabled={page + 200 >= lines.length}
            onClick={() => jump(page + 200)}
          >
            →
          </button>
        </>
      )}
    </>
  );
}
function JsonPreview({ raw }: { raw: string }) {
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === "object" ? <Fields data={obj} /> : <pre>{raw}</pre>;
  } catch {
    return <pre>{raw}</pre>;
  }
}
type PartProps = {
  rpc: Send;
  source: { attemptId: string; artifactId: string };
  part: TextPart;
  digest: string;
  render: (raw: string) => React.ReactNode;
  t: Translate;
};
function Part({ rpc, source, part, digest, render, t }: PartProps) {
  const { value, waiting } = useLoad(t, JSON.stringify([source, part, digest]), () =>
    artifact(rpc, { ...source, digest }, t, part),
  );
  return value === undefined ? waiting : render(value);
}
type ViewerProps = {
  a: TypedArtifactRef;
  ev: AttemptEvidence;
  rpc: Send;
  pid: string;
  t: Translate;
  locale: Locale;
  onOpen: (attemptId: string) => void;
  compact?: boolean;
};
export function Viewer({ a, ev, rpc, pid, t, locale, onOpen, compact = false }: ViewerProps) {
  const source = {
    projectId: pid,
    attemptId: ev.manifest.attempt.attemptId,
    artifactId: a.artifactId,
    digest: a.digest,
  };
  const read = (part: TextPart, digest: string, render: PartProps["render"]) => (
    <Part {...{ part, digest, rpc, source, render, t }} />
  );
  switch (a.kind) {
    case "figure":
      return (
        <>
          <EvidenceData
            {...{ rpc, pid, locale, ev, onOpen }}
            selected={a.artifactId}
            warning={ev.staleExplanation || ev.manifest.checks.some(c => !c.passed) ? "⚠" : ""}
          />
          <details>
            <summary>{t("stand.Figuregenerator")}</summary>
            {a.generator || "—"} {a.generatorVersion}
            {a.generatorSourceDigest && read("generator", a.generatorSourceDigest, raw => <pre>{raw}</pre>)}
          </details>
        </>
      );
    case "table":
      return (
        <>
          <Table {...{ d: a, source, t, rpc, pid, onOpen }} />
          <details>
            <summary>{t("stand.Schema")}</summary>
            <Fields
              data={{
                columns: a.columns,
                rowCount: a.rowCount,
                blocks: a.blocks?.length,
              }}
            />
          </details>
        </>
      );
    case "quantity":
      return (
        <>
          <h2>
            {a.value == null
              ? a.missingReason
              : new Intl.NumberFormat(locale, {
                  maximumSignificantDigits: 12,
                }).format(a.value) +
                " " +
                a.unit}
          </h2>
          <Fields
            data={{
              GUM: a.uncertaintyGUM,
              MC: a.uncertaintyMC,
              k: a.coverageFactor,
              p: a.coverageProbability,
              "ν eff": a.effectiveDof,
              intervalLow: a.intervalLow,
              intervalHigh: a.intervalHigh,
              nearZero: a.nearZero,
              relDiffPct: a.relDiffPct,
              method: a.method,
            }}
          />
          {a.uncertaintyBudgetDigest && (
            <details open={!compact}>
              <summary>{t("stand.Uncertaintybudget")}</summary>
              {read("budget", a.uncertaintyBudgetDigest, raw => {
                const b = JSON.parse(raw) as Partial<UncertaintyReport>;
                return (
                  <>
                    <div className="sc-scroll">
                      <table>
                        <thead>
                          <tr>
                            {["x", "u(x)", "∂y/∂x", "u²", "%"].map(k => (
                              <th key={k}>{k}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {b.budget?.map(v => (
                            <tr key={v.name}>
                              <th>
                                {v.name} · {v.value} {v.unit}
                              </th>
                              <td>{v.uncertainty}</td>
                              <td>{v.sensitivity}</td>
                              <td>{v.varianceContribution}</td>
                              <td>{v.sharePct}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {b.covarianceTerms?.map(c => (
                      <p key={c.left + c.right}>
                        {c.left} × {c.right} · {c.varianceContribution}
                      </p>
                    ))}
                    <Fields
                      data={{
                        correlations: b.correlationMatrix,
                        convergence: b.convergence,
                        expanded: b.expandedUncertaintyGUM,
                      }}
                    />
                  </>
                );
              })}
            </details>
          )}
        </>
      );
    case "proof":
      return (
        <>
          <h3>{a.theorem}</h3>
          <strong>
            {a.sorryCount || a.axioms.includes("sorryAx")
              ? "⛔ sorry"
              : a.unapprovedAxioms.length
                ? "⛔ " + a.unapprovedAxioms.join(", ")
                : a.status === "blocked"
                  ? t("stand.Blocked")
                  : a.status === "verified"
                    ? t("stand.Importedverificationclaim")
                    : t("stand.Unchecked")}
          </strong>
          <LeanAudit
            key={JSON.stringify(source)}
            rpc={rpc}
            t={t}
            attemptId={source.attemptId}
            artifactId={a.artifactId}
            sourceDigest={a.sourceDigest}
          />
          {a.usesNativeDecide && <strong>⚠ native_decide</strong>}
          <Fields
            data={{
              toolchain: a.toolchain,
              leanVersion: a.leanVersion,
              axioms: a.axioms,
              sorryCount: a.sorryCount,
              dependencies: a.dependencies,
            }}
          />
          {read("source", a.sourceDigest, raw => (
            <TextView {...{ raw, t }} />
          ))}
        </>
      );
    case "metrics":
      return (
        <>
          <h3>
            {a.modelName} · {a.backend} / {a.device}
          </h3>
          {Object.entries(a.scalars).map(([k, v]) => {
            const d = a.definitions?.[k];
            return (
              <p key={k}>
                {k} {d?.split} {d && { maximize: "↑", minimize: "↓", neutral: undefined }[d.direction]}{" "}
                <b>
                  {String(v)} {d?.unit}
                </b>
              </p>
            );
          })}
          <Fields
            data={{
              seed: a.seed,
              splitDigest: a.splitDigest,
              parameters: a.parameterCount,
              hyperparameters: a.hyperparameters,
            }}
          />
          {a.curvesDigest &&
            read("curves", a.curvesDigest, raw => {
              const plot = plotOf(raw);
              return plot ? (
                <Plot data={plot} t={t} source={source} identity={JSON.stringify(source)} />
              ) : (
                <pre>{raw.slice(0, 2000)}</pre>
              );
            })}
        </>
      );
    case "dataset_ref":
      return <DatasetRef a={{ ...a, attemptId: source.attemptId }} {...{ rpc, pid, t, onOpen }} />;
    case "custom":
      return a.display === "download" ? (
        <Fields data={{ bytes: a.bytes, mediaType: a.mediaType, digest: a.digest }} />
      ) : (
        read("content", a.digest, raw => <TextView {...{ raw, t, display: a.display }} />)
      );
  }
}
type DatasetRefProps = {
  a: Extract<TypedArtifactRef, { kind: "dataset_ref" }> & { attemptId: string };
  rpc: Send;
  pid: string;
  t: Translate;
  onOpen: (attemptId: string) => void;
};
function DatasetRef({ a, rpc, pid, t, onOpen }: DatasetRefProps) {
  const [msg, set] = useState(""),
    [d, show] = useState<RpcResultOf<"dataset.get">>();
  const source = { ...a.dataset, digest: a.digest };
  return (
    <>
      <Fields
        data={{
          ...a.dataset,
          bytes: a.bytes,
          digest: a.digest,
          packaged: a.packaged,
        }}
      />
      <button
        onClick={async () => {
          set("…");
          try {
            if (a.dataset) {
              await rpc("dataset.verify", { source });
              show(await rpc("dataset.get", { source }));
            } else
              await rpc("graph.artifact.get", {
                attemptId: a.attemptId,
                artifactId: a.artifactId,
                expectedDigest: a.digest,
                encoding: "base64",
              });
            set("✓ SHA-256");
          } catch (e) {
            set(errorText(t, e));
          }
        }}
      >
        {t("stand.Verifyintegrity")}
      </button>{" "}
      {msg}
      {d && <Table {...{ source, pid, t, onOpen, rpc, d }} />}
    </>
  );
}
type ReviewInfoProps = { ev: RpcResultOf<"graph.evidence.get">; rpc: Send; t: Translate };
export function ReviewInfo({ ev, rpc, t }: ReviewInfoProps) {
  /** The record of the rerun, or a text: that it runs, or why it has failed. */
  const [result, set] = useState<RpcResultOf<"project.rerunVerify"> | string | null>(null),
    m = ev.manifest;
  return (
    <>
      <details>
        <summary>{t("stand.Checksandsource")}</summary>
        <Fields
          data={{
            checks: m.checks,
            verifications: ev.verifications,
            environment: ev.environment,
            input: ev.input,
          }}
        />
        <pre>{ev.source}</pre>
      </details>
      <details>
        <summary>{t("stand.Reproducibility")}</summary>
        <Fields
          data={{
            ...m.reproducibility,
            execution: m.execution,
            sandbox: ev.sandbox,
            history: ev.reproducibilityVerifications,
          }}
        />
        {m.execution && m.reproducibility.criterion !== "unavailable" && (
          <button
            disabled={result === "…"}
            onClick={async () => {
              set("…");
              try {
                set(
                  await rpc("project.rerunVerify", {
                    attemptId: m.attempt.attemptId,
                  }),
                );
              } catch (e) {
                set(errorText(t, e));
              }
            }}
          >
            {t("stand.Rerunandverify")}
          </button>
        )}
        {result && <pre>{JSON.stringify(result, null, 2)}</pre>}
      </details>
      <details>
        <summary>{t("stand.Provenance")}</summary>
        <Fields data={{ ...m.attempt, bindingId: m.bindingId, lineage: ev.lineage }} />
      </details>
    </>
  );
}

function LeanAudit({
  rpc,
  t,
  attemptId,
  artifactId,
  sourceDigest,
}: {
  rpc: Send;
  t: Translate;
  attemptId: string;
  artifactId: string;
  sourceDigest: string;
}) {
  const target = { attemptId, artifactId, sourceDigest };
  const [view, set] = useState<RpcResultOf<"science.lean.latest">>(null);
  const [busy, wait] = useState(true);
  const [error, fail] = useState("");
  useEffect(() => {
    let live = true;
    void rpc("science.lean.latest", target)
      .then(
        r => {
          if (live) set(r);
        },
        e => {
          if (live) fail(errorText(t, e));
        },
      )
      .finally(() => {
        if (live) wait(false);
      });
    return () => {
      live = false;
    };
  }, [attemptId, artifactId, sourceDigest]);
  async function run() {
    wait(true);
    fail("");
    try {
      set(await rpc("science.lean.check", { ...target, requestId: crypto.randomUUID() }));
    } catch (e) {
      fail(String(e).includes("Lean 4.37.1 unavailable") ? t("stand.LocalLeanengineunavailable") : errorText(t, e));
    } finally {
      wait(false);
    }
  }
  return (
    <section>
      <button disabled={busy} onClick={run}>
        {busy ? "…" : t("stand.checkLean")}
      </button>
      {error && <p role="alert">{error}</p>}
      {view && (
        <details>
          <summary>
            {t("stand.localLean")} ·{" "}
            {view.status === "verified"
              ? t("stand.leanPassed")
              : view.status === "blocked"
                ? t("stand.Blocked")
                : t("stand.Unchecked")}{" "}
            · {view.elapsedMs} ms
          </summary>
          <Fields
            data={{
              axioms: view.axioms,
              native_decide: view.usesNativeDecide,
              exitCode: view.exitCode,
              "SHA-256": view.reportDigest,
            }}
          />
          <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{view.diagnostic}</pre>
        </details>
      )}
    </section>
  );
}
