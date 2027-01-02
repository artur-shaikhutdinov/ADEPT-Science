import { SkillLibrary } from "./SkillLibrary.tsx";
import React from "react";
import { Dialog } from "@base-ui/react/dialog";
import type {
  SkillPolicies,
  SkillCatalog,
  RecordedSkillPin,
  UnitSkillReceipt,
} from "../../../../packages/contracts/src/browser.ts";
import { sameRevision, skillPortability } from "../../../../packages/domain/src/skill-selection.ts";
import { LAYER_PRIORITY, useLayer } from "../hooks/useLayerStack.ts";
import { translate, type Locale } from "../i18n/index.ts";
import type { Dispatcher } from "../lib/dispatcher.ts";

type Props = { locale: Locale; projectId: string; dispatch: Dispatcher["dispatch"]; close: () => void };
export function SkillDialog({ locale, projectId, dispatch, close }: Props) {
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  const [catalog, setCatalog] = React.useState<SkillCatalog>();
  const [pins, setPins] = React.useState<RecordedSkillPin[]>([]);
  const [rules, setRules] = React.useState<SkillPolicies>({ policies: [], copies: [] });
  const [consent, ask] = React.useState(false);
  const [choice, select] = React.useState<string>();
  const [busy, setBusy] = React.useState(true);
  const [failed, setFailed] = React.useState(false);
  const [receipt, setReceipt] = React.useState<UnitSkillReceipt>();
  const [value, setValue] = React.useState("125");
  const [fromUnit, setFrom] = React.useState("cm");
  const [toUnit, setTo] = React.useState("m");
  useLayer({ id: "skill-dialog", active: true, priority: LAYER_PRIORITY.MODAL, onEscape: close });
  const [generation, refresh] = React.useReducer(n => n + 1, 0);
  const lookup = React.useRef(dispatch);
  lookup.current = dispatch;
  React.useEffect(() => {
    let active = true;
    setBusy(true);
    setFailed(false);
    void lookup
      .current(async ({ send }) => Promise.all([send("skill.list"), send("skill.pins"), send("skill.policies")]), {
        project: projectId,
      })
      .then(data => {
        if (!active) return;
        setBusy(false);
        if (!data) {
          setFailed(true);
          return;
        }
        setRules(data[2]);
        setCatalog(data[0]);
        setPins(data[1]);
      });
    return () => {
      active = false;
    };
  }, [projectId, generation]);
  const report = skillPortability(catalog?.skills ?? [], pins, rules);
  const ordered = React.useMemo(() => {
    const groups = new Map<string, NonNullable<typeof catalog>["skills"]>();
    for (const s of catalog?.skills ?? []) {
      const group = groups.get(s.skillId) ?? [];
      group.push(s);
      groups.set(s.skillId, group);
    }
    return [...groups].flatMap(([id, group]) => {
      const policy = rules.policies.find(p => p.skillId === id);
      const pin = pins.find(p => p.pin.skillId === id);
      const rank = (s: (typeof group)[number]) => {
        if (pin && sameRevision(s, pin.pin)) return -1;
        const i = policy?.priority.indexOf(s.sourceId) ?? -1;
        return i < 0 ? Infinity : i;
      };
      return group.sort((a, b) => rank(a) - rank(b));
    });
  }, [catalog, rules, pins]);
  const index = Math.max(
    0,
    ordered.findIndex(s => s.sourceId + "/" + s.skillId === choice),
  );
  const revision = ordered[index];
  const current = pins.find(item => item.pin.skillId === revision?.skillId);
  const prospective = revision && report.candidates.find(c => sameRevision(revision, c.pin));
  const matches = revision && current && sameRevision(revision, current.pin);
  const policy = rules.policies.find(p => p.skillId === revision?.skillId);
  const copy = rules.copies.find(c => c.pinEventId === current?.eventId);
  const allowed = revision?.libraryAllowsCopy !== false && revision?.manifest.distribution === "copy-permitted";
  async function changePolicy(change: {
    priority?: string[];
    mandatoryPinEventId?: string | null;
    allowCopy?: boolean;
  }) {
    if (!revision || busy) return;
    setBusy(true);
    ask(false);
    const result = await dispatch(
      ({ send }) =>
        send("skill.policy", {
          skillId: revision.skillId,
          expectedEventId: policy?.eventId ?? null,
          requestId: crypto.randomUUID(),
          priority: policy?.priority ?? [],
          mandatoryPinEventId: policy?.mandatoryPinEventId ?? null,
          allowCopy: policy?.allowCopy ?? false,
          ...change,
        }),
      { project: projectId },
    );
    setBusy(false);
    setFailed(!result);
    if (result) {
      setRules(result);
      select(revision.sourceId + "/" + revision.skillId);
    } else {
      refresh();
    }
  }
  async function include() {
    if (!matches || !current || !policy || busy || !consent) return;
    setBusy(true);
    ask(false);
    const result = await dispatch(
      ({ send }) =>
        send("skill.copy", {
          requestId: crypto.randomUUID(),
          consent: current.pin,
          pinEventId: current.eventId,
          policyEventId: policy.eventId,
        }),
      { project: projectId },
    );
    setBusy(false);
    setFailed(!result);
    if (result) setRules(r => ({ ...r, copies: [...r.copies, result] }));
    else refresh();
  }
  async function pin() {
    if (!revision || busy) return;
    const { sourceId, skillId, version, digest } = revision;
    setBusy(true);
    const result = await dispatch(
      ({ send }) =>
        send("skill.pin", {
          requestId: crypto.randomUUID(),
          pin: { sourceId, skillId, version, digest },
          expectedEventId: current?.eventId ?? null,
        }),
      { project: projectId },
    );
    setBusy(false);
    setFailed(!result);
    if (result) {
      select(sourceId + "/" + skillId);
      setPins(old => [...old.filter(item => item.pin.skillId !== skillId), result]);
    } else {
      refresh();
    }
  }
  async function run() {
    if (!matches || !current || busy) return;
    setBusy(true);
    setReceipt(undefined);
    const result = await dispatch(
      ({ send }) =>
        send("skill.runUnits", {
          requestId: crypto.randomUUID(),
          pinEventId: current.eventId,
          input: { value: Number(value), fromUnit, toUnit },
        }),
      { project: projectId },
    );
    setBusy(false);
    setFailed(!result);
    setReceipt(result);
  }
  return (
    <Dialog.Root
      open
      onOpenChange={open => {
        if (!open) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="palette-backdrop" />
        <Dialog.Popup className="palette-modal acp-modal" data-testid="skill-dialog">
          <Dialog.Title className="acp-modal-title">{t("skills.title")}</Dialog.Title>
          <div className="acp-modal-form" style={{ overflowY: "auto", overflowWrap: "anywhere" }}>
            <SkillLibrary
              key={projectId}
              locale={locale}
              projectId={projectId}
              refresh={() => {
                ask(false);
                setReceipt(undefined);
                refresh();
              }}
            />
            {failed && <p role="alert">{t("skills.failed")}</p>}
            {catalog && (
              <details>
                <summary>
                  {t("skills.portability")} · {report.current.length}
                </summary>
                <p>{t("skills.transferNote")}</p>
                {report.current.map(item => (
                  <div key={item.eventId}>
                    <strong>
                      {item.pin.skillId} · {item.pin.version}
                    </strong>{" "}
                    · {item.pin.sourceId}
                    <p>
                      {t(`skills.transfer.${item.status}`)}
                      {item.bytes !== undefined ? " · " + item.bytes + " B" : ""}
                    </p>
                  </div>
                ))}
                <p>
                  {t("skills.previousCopies")} · {report.historicalCopies.length}
                </p>
                <p>
                  {t("skills.recordedBytes")} · {report.recordedBytes} B
                </p>
              </details>
            )}
            {catalog?.issues.map(issue => (
              <p key={issue.name}>
                {issue.name} · {issue.reason}
              </p>
            ))}
            {catalog &&
              pins
                .filter(p => !catalog.skills.some(s => sameRevision(s, p.pin)))
                .map(p => (
                  <p key={p.eventId}>
                    {t("skills.unavailable")} · {p.pin.skillId} · {p.pin.digest}
                  </p>
                ))}
            {revision && catalog && (
              <>
                <select
                  aria-label={t("skills.title")}
                  value={index}
                  disabled={busy}
                  onChange={e => {
                    const next = ordered[Number(e.target.value)];
                    select(next.sourceId + "/" + next.skillId);
                    ask(false);
                    setReceipt(undefined);
                    setFailed(false);
                  }}
                >
                  {ordered.map((s, i) => (
                    <option key={s.sourceId + "/" + s.skillId} value={i}>
                      {s.sourceId === "builtin" ? t("skills.units") : s.manifest.title} · {s.sourceId} · {s.version}
                    </option>
                  ))}
                </select>
                <div>
                  {t("skills.inputs")} · {revision.manifest.inputs.join(", ")} → {revision.manifest.outputs.join(", ")}
                </div>
                <div>
                  {t("skills.requires")} ·{" "}
                  {[...revision.manifest.dependencies, ...revision.manifest.permissions].join(", ") || "—"}
                </div>
                <details>
                  <summary>SHA-256 · {revision.digest.slice(0, 12)}…</summary>
                  <code>{revision.digest}</code>
                  {revision.files.map(f => (
                    <p key={f.path}>
                      {f.path} · {f.size} B<br />
                      <code>{f.digest}</code>
                    </p>
                  ))}
                </details>
                <small>{t("skills.reference")}</small>
                {prospective && (
                  <p data-testid="skill-portability-preview">
                    {t("skills.portability")} · {t(`skills.transfer.${prospective.status}`)} · {prospective.fileCount} ·{" "}
                    {prospective.bytes} B
                  </p>
                )}
                <details>
                  <summary>{t("skills.policy")}</summary>
                  <label>
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={policy?.priority[0] === revision.sourceId}
                      onChange={e =>
                        void changePolicy({
                          priority: e.target.checked
                            ? [revision.sourceId, ...(policy?.priority ?? []).filter(s => s !== revision.sourceId)]
                            : (policy?.priority ?? []).filter(s => s !== revision.sourceId),
                        })
                      }
                    />{" "}
                    {t("skills.preferred")} · {revision.sourceId}
                  </label>
                  {matches && current && (
                    <label>
                      <input
                        type="checkbox"
                        disabled={busy}
                        checked={!!policy?.mandatoryPinEventId}
                        onChange={e =>
                          void changePolicy({ mandatoryPinEventId: e.target.checked ? current.eventId : null })
                        }
                      />{" "}
                      {t("skills.lock")}
                    </label>
                  )}
                  {matches && current && copy ? (
                    <p>
                      {t("skills.copied")} · {copy.fileCount} · {copy.bytes} B
                    </p>
                  ) : !allowed ? (
                    <p>{t("skills.restricted")}</p>
                  ) : (
                    <>
                      <label>
                        <input
                          type="checkbox"
                          disabled={busy}
                          checked={!!policy?.allowCopy}
                          onChange={e => void changePolicy({ allowCopy: e.target.checked })}
                        />{" "}
                        {t("skills.allowCopy")}
                      </label>
                      {matches &&
                        policy?.allowCopy &&
                        (consent ? (
                          <div>
                            <p>
                              {t("skills.copyWarning")} · {revision.files.reduce((n, f) => n + f.size, 0)} B
                            </p>
                            <button disabled={busy} onClick={() => void include()}>
                              {t("skills.copy")}
                            </button>
                            <button onClick={() => ask(false)}>{t("common.cancel")}</button>
                          </div>
                        ) : (
                          <button disabled={busy} onClick={() => ask(true)}>
                            {t("skills.copy")}…
                          </button>
                        ))}
                    </>
                  )}
                </details>
                {matches ? (
                  <strong>
                    {t("skills.pinned")} · #{current.seq}
                  </strong>
                ) : (
                  <>
                    {current && (
                      <p>
                        {t("skills.pinned")} · {current.pin.sourceId} · {current.pin.version} · {current.pin.digest}
                      </p>
                    )}
                    {policy?.mandatoryPinEventId && <strong>{t("skills.lock")}</strong>}
                    <button
                      disabled={busy || !!policy?.mandatoryPinEventId}
                      data-testid="skill-pin"
                      onClick={() => void pin()}
                    >
                      {current ? t("skills.replace") : t("skills.pin")}
                    </button>
                  </>
                )}
                {matches && revision.sourceId === "builtin" && (
                  <form
                    className="acp-modal-form"
                    onChange={() => setReceipt(undefined)}
                    onSubmit={e => {
                      e.preventDefault();
                      void run();
                    }}
                  >
                    <label>
                      {t("skills.value")}
                      <input
                        required
                        type="number"
                        step="any"
                        disabled={busy}
                        value={value}
                        onChange={e => setValue(e.target.value)}
                      />
                    </label>
                    <label>
                      {t("skills.from")}
                      <input
                        required
                        maxLength={80}
                        disabled={busy}
                        value={fromUnit}
                        onChange={e => setFrom(e.target.value)}
                      />
                    </label>
                    <label>
                      {t("skills.to")}
                      <input
                        required
                        maxLength={80}
                        disabled={busy}
                        value={toUnit}
                        onChange={e => setTo(e.target.value)}
                      />
                    </label>
                    <button
                      className="primary"
                      data-testid="skill-run"
                      disabled={busy || !fromUnit.trim() || !toUnit.trim()}
                    >
                      {t("skills.run")}
                    </button>
                    {receipt && (
                      <output data-testid="skill-output">
                        {receipt.result.passed
                          ? receipt.result.value + " " + receipt.result.unit + " · " + receipt.result.dimensionality
                          : receipt.result.error}{" "}
                        · #{receipt.seq}
                      </output>
                    )}
                  </form>
                )}
              </>
            )}
            <button className="ghost" onClick={close}>
              {t("common.close")}
            </button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
