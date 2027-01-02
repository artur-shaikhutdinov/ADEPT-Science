import { useExperiment } from "../store/experiment.ts";
import { useOpenProject } from "../hooks/useOpenProject.ts";
import React from "react";
import type {
  GitPlan,
  GitStepReceipt,
  WorktreeInfo,
  WorktreeDiff,
  WorktreePreview,
  ApplyReceipt,
  WorktreeCheckpoint,
} from "../../../../packages/contracts/src/browser.ts";
import type { Dispatcher, Command } from "../lib/dispatcher.ts";
import { translate, type Locale } from "../i18n/index.ts";

type Props = { project: string; dispatch: Dispatcher["dispatch"]; locale: Locale; refresh: () => void };

export function WorktreePanel({ project, dispatch, locale, refresh }: Props) {
  const { activeThreadId } = useOpenProject();
  const experiment = useExperiment(project, activeThreadId);
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  const [busy, setBusy] = React.useState(false);
  const [trees, setTrees] = React.useState<WorktreeInfo[]>([]);
  const [preview, setPreview] = React.useState<WorktreePreview>();
  const [selected, setSelected] = React.useState<string[]>([]);
  const [partial, setPartial] = React.useState(new Map<string, number[]>());
  const [plan, setPlan] = React.useState<GitPlan>();
  const [committed, setCommitted] = React.useState<GitStepReceipt>();
  async function previewGit(worktreeId: string) {
    setPlan(undefined);
    setCommitted(undefined);
    const next = await request(({ send }) => send("worktree.git.preview", { worktreeId }));
    setPlan(next);
  }
  async function confirmGit() {
    if (!plan) return;
    const { worktreeId, step, reviewDigest } = plan;
    setPlan(undefined);
    const saved = await request(({ send }) =>
      send("worktree.git.confirm", { requestId: crypto.randomUUID(), worktreeId, step, reviewDigest }),
    );
    if (saved) {
      setCommitted(saved);
      setDiff(undefined);
      refresh();
    }
  }
  const [diff, setDiff] = React.useState<WorktreeDiff>();
  const [receipt, setReceipt] = React.useState<ApplyReceipt | WorktreeCheckpoint>();
  const [history, setHistory] = React.useState<WorktreeCheckpoint[]>([]);
  const [confirm, setConfirm] = React.useState<"apply" | "restore">();
  const [removal, selectRemoval] = React.useState<string>();
  async function remove(tree: WorktreeInfo) {
    const result = await request(({ send }) =>
      send("worktree.remove", { requestId: crypto.randomUUID(), worktreeId: tree.worktreeId, snapshot: tree.snapshot }),
    );
    if (result) {
      if (experiment.id === tree.worktreeId) experiment.select();
      setTrees(rows => rows.filter(r => r.worktreeId !== tree.worktreeId));
      if (diff?.worktreeId === tree.worktreeId) setDiff(undefined);
    }
  }
  async function request<T>(command: (cmd: Command) => Promise<T>) {
    setBusy(true);
    selectRemoval(undefined);
    setConfirm(undefined);
    try {
      return await dispatch(command, { project });
    } finally {
      setBusy(false);
    }
  }
  const selection = {
    includeNew: preview?.changes.filter(f => f.status === "??" && selected.includes(f.path)).map(f => f.path) ?? [],
    excludeTracked:
      preview?.changes.filter(f => f.status !== "??" && !selected.includes(f.path)).map(f => f.path) ?? [],
  };
  const reviewed = preview?.changes.every(f => f.selected === selected.includes(f.path));
  async function load() {
    const data = await request(async ({ send }) =>
      Promise.all([send("worktree.list"), send("worktree.preview", selection), send("worktree.checkpoints")]),
    );
    setDiff(undefined);
    setPreview(data?.[1]);
    if (data) {
      setTrees(data[0]);
      setHistory(data[2]);
      setReceipt(data[2].find(item => item.status === "pending"));
      setSelected(data[1].changes.filter(f => f.selected).map(f => f.path));
    }
  }
  async function create() {
    if (!reviewed || !preview) return;
    const created = await request(({ send }) =>
      send("worktree.create", { ...selection, requestId: crypto.randomUUID(), reviewDigest: preview.reviewDigest }),
    );
    if (created) setTrees(old => [...old, created]);
    else setPreview(undefined);
  }
  async function compare(worktreeId: string) {
    const result = await request(({ send }) => send("worktree.diff", { worktreeId }));
    setSelected([]);
    setPreview(undefined);
    setPartial(new Map());
    setDiff(result);
  }
  async function apply() {
    if (!diff || !selected.length) return;
    const saved = await request(({ send }) =>
      send("worktree.apply", {
        requestId: crypto.randomUUID(),
        worktreeId: diff.worktreeId,
        reviewDigest: diff.reviewDigest,
        paths: selected,
        choices: selected.map(path => ({
          path,
          ...(diff.files.find(f => f.path === path)?.state === "conflict" ? { resolveConflict: true as const } : {}),
          ...(partial.has(path) ? { hunks: partial.get(path) } : {}),
        })),
      }),
    );
    if (saved) {
      setHistory([]);
      setReceipt(saved);
      setDiff(undefined);
      setSelected([]);
      refresh();
    }
  }
  async function restore() {
    if (!receipt) return;
    const restored = await request(({ send }) =>
      send("worktree.restore", { requestId: crypto.randomUUID(), checkpointId: receipt.checkpointId }),
    );
    if (restored) {
      setReceipt(restored);
      setHistory([]);
    }
    setDiff(undefined);
    setPreview(undefined);
    setSelected([]);
    refresh();
  }
  function toggle(name: string) {
    const next = new Map(partial);
    next.delete(name);
    setPartial(next);
    setConfirm(undefined);
    setSelected(old => (old.includes(name) ? old.filter(f => f !== name) : [...old, name]));
  }
  return (
    <details className="attempt-card" data-testid="worktree-panel" style={{ overflowWrap: "anywhere" }}>
      <summary>{t("branches.title")}</summary>
      <fieldset disabled={busy} style={{ border: 0, padding: 0, minWidth: 0, display: "grid", gap: 8 }}>
        <button onClick={() => void load()}>{t("branches.preview")}</button>
        {preview && (
          <>
            <code>HEAD · {preview.head.slice(0, 12)}</code>
            <small>{t("branches.selection")}</small>
            {preview.changes.map(f => (
              <label key={f.path}>
                <input type="checkbox" checked={selected.includes(f.path)} onChange={() => toggle(f.path)} />{" "}
                <code>{f.status}</code> {f.path}
              </label>
            ))}
            {reviewed && (
              <>
                <small>SHA-256 · {preview.reviewDigest}</small>
                <button className="primary" onClick={() => void create()}>
                  {t("branches.create")}
                </button>
              </>
            )}
          </>
        )}
        {trees
          .filter(tree => tree.status !== "removed")
          .map(tree => (
            <div key={tree.worktreeId}>
              {tree.status === "created" && activeThreadId && (
                <button
                  aria-pressed={experiment.id === tree.worktreeId}
                  onClick={() => experiment.select(experiment.id === tree.worktreeId ? undefined : tree.worktreeId)}
                >
                  {experiment.id === tree.worktreeId ? t("branches.primary") : t("branches.use")}
                </button>
              )}
              {tree.status === "created" && activeThreadId && (
                <button
                  onClick={() =>
                    void request(async ({ send }) => {
                      const { sessions } = await send("harness.session.list");
                      for (const session of sessions)
                        if (
                          session.live &&
                          !session.activeTurnId &&
                          session.worktreeId === tree.worktreeId &&
                          session.threadId === activeThreadId
                        )
                          await send("harness.session.close", { sessionId: session.sessionId });
                    })
                  }
                >
                  {t("branches.closeSessions")}
                </button>
              )}
              {tree.status === "created" && (
                <button onClick={() => void previewGit(tree.worktreeId)}>
                  {t("branches.reviewGit")} · {tree.worktreeId.slice(0, 8)}
                </button>
              )}
              <button disabled={tree.status !== "created"} onClick={() => void compare(tree.worktreeId)}>
                {tree.status === "created" ? t("branches.compare") : tree.status} · {tree.worktreeId.slice(0, 8)}
              </button>
              {tree.status === "created" &&
                (removal === tree.worktreeId ? (
                  <div>
                    <p>{t("branches.removeInfo")}</p>
                    <button onClick={() => void remove(tree)}>{t("branches.remove")}</button>
                    <button onClick={() => selectRemoval(undefined)}>{t("common.cancel")}</button>
                  </div>
                ) : (
                  <button
                    onClick={() => {
                      setConfirm(undefined);
                      selectRemoval(tree.worktreeId);
                    }}
                  >
                    {t("branches.remove")}…
                  </button>
                ))}
            </div>
          ))}
        {committed && (
          <output>
            {committed.ref} · {committed.commit}
            {committed.step !== "merge" && (
              <button onClick={() => void previewGit(committed.worktreeId)}>{t("branches.nextGit")}</button>
            )}
          </output>
        )}
        {plan && (
          <section className="attempt-card">
            <strong>{plan.message}</strong>
            <p>
              {plan.ref} · {plan.author}
            </p>
            <code>
              {plan.parent} → {plan.target}
            </code>
            <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "38vh", overflow: "auto" }}>
              {plan.patch}
            </pre>
            <button onClick={() => setPlan(undefined)}>{t("branches.cancelGit")}</button>
            <button className="primary" onClick={() => void confirmGit()}>
              {t(
                plan.recovery === "rollback"
                  ? "branches.undoGit"
                  : plan.recovery === "complete"
                    ? "branches.finishGit"
                    : plan.step === "author"
                      ? "branches.authorGit"
                      : plan.step === "experiment"
                        ? "branches.experimentGit"
                        : "branches.mergeGit",
              )}
            </button>
          </section>
        )}
        {diff && (
          <>
            <strong>
              {t("branches.diff")} · {diff.worktreeId.slice(0, 8)}
            </strong>
            {!diff.files.length && <span>{t("branches.empty")}</span>}
            {diff.files.map(f => (
              <div key={f.path}>
                <label>
                  <input
                    type="checkbox"
                    disabled={f.state === "applied"}
                    ref={input => {
                      if (input) input.indeterminate = partial.has(f.path);
                    }}
                    checked={selected.includes(f.path) && !partial.has(f.path)}
                    onChange={() => toggle(f.path)}
                  />{" "}
                  {f.path} ·{" "}
                  {t(
                    f.state === "conflict"
                      ? "branches.conflict"
                      : f.state === "applied"
                        ? "branches.applied"
                        : "branches.ready",
                  )}
                </label>
                {f.state === "conflict" && <p role="note">{t("branches.overwrite")}</p>}
                {f.hunks && (
                  <details>
                    <summary>
                      {t("branches.hunks")} · {f.hunks.length}
                    </summary>
                    {f.hunks.map((h, index) => {
                      const all = f.hunks!.map((_, i) => i);
                      const picked = partial.get(f.path) ?? (selected.includes(f.path) ? all : []);
                      return (
                        <div key={index}>
                          <label>
                            <input
                              type="checkbox"
                              checked={picked.includes(index)}
                              onChange={e => {
                                const updated = e.target.checked ? [...picked, index] : picked.filter(i => i !== index);
                                const next = new Map(partial);
                                if (updated.length && updated.length !== all.length) next.set(f.path, updated);
                                else next.delete(f.path);
                                setPartial(next);
                                setConfirm(undefined);
                                setSelected(old => [
                                  ...old.filter(name => name !== f.path),
                                  ...(updated.length ? [f.path] : []),
                                ]);
                              }}
                            />
                            #{index + 1} · L{h.start + 1}
                          </label>
                          <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                            {h.before && <del>{"− " + h.before}</del>}
                            {"\n"}
                            {h.after && <ins>{"+ " + h.after}</ins>}
                          </pre>
                        </div>
                      );
                    })}
                  </details>
                )}
                <details>
                  <summary>SHA-256</summary>
                  <code>
                    {f.primary ?? "∅"} → {f.experiment ?? "∅"}
                  </code>
                </details>
              </div>
            ))}
            <button disabled={!selected.length} onClick={() => setConfirm("apply")}>
              {t("branches.apply")} ({selected.length})
            </button>
          </>
        )}
        {history.length > 0 && (
          <details>
            <summary>
              {t("branches.checkpoint")} · {history.length}
            </summary>
            {history.map(item => (
              <button
                key={item.checkpointId}
                disabled={item.status === "restored"}
                onClick={() => {
                  setConfirm(undefined);
                  setReceipt(item);
                }}
              >
                {item.checkpointId.slice(0, 8)} · {item.paths.join(", ")}
              </button>
            ))}
          </details>
        )}
        {receipt && (
          <>
            <code>
              {receipt.status === "restored" ? t("branches.restored") : t("branches.checkpoint")} ·{" "}
              {receipt.checkpointId}
            </code>
            {"paths" in receipt && <span>{receipt.paths.join(", ")}</span>}
            {receipt.status === "pending" && <strong>{t("branches.pending")}</strong>}
            {receipt.status !== "restored" && (
              <button onClick={() => setConfirm("restore")}>{t("branches.restore")}</button>
            )}
          </>
        )}
        {confirm && (
          <>
            <strong>{t(confirm === "apply" ? "branches.confirmApply" : "branches.confirmRestore")}</strong>
            <button className="primary" onClick={() => void (confirm === "apply" ? apply() : restore())}>
              {t(confirm === "apply" ? "branches.apply" : "branches.restore")}
            </button>
            <button onClick={() => setConfirm(undefined)}>{t("common.cancel")}</button>
          </>
        )}
      </fieldset>
    </details>
  );
}
