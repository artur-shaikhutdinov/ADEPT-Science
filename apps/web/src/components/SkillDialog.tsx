import React from "react";
import { Dialog } from "@base-ui/react/dialog";
import type { SkillCatalog, RecordedSkillPin, UnitSkillReceipt } from "../../../../packages/contracts/src/browser.ts";
import { sameRevision } from "../../../../packages/domain/src/skill-selection.ts";
import { LAYER_PRIORITY, useLayer } from "../hooks/useLayerStack.ts";
import { translate, type Locale } from "../i18n/index.ts";
import type { Dispatcher } from "../lib/dispatcher.ts";

type Props = { locale: Locale; projectId: string; dispatch: Dispatcher["dispatch"]; close: () => void };
export function SkillDialog({ locale, projectId, dispatch, close }: Props) {
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  const [catalog, setCatalog] = React.useState<SkillCatalog>();
  const [pins, setPins] = React.useState<RecordedSkillPin[]>([]);
  const [index, select] = React.useState(0);
  const [busy, setBusy] = React.useState(true);
  const [failed, setFailed] = React.useState(false);
  const [receipt, setReceipt] = React.useState<UnitSkillReceipt>();
  const [value, setValue] = React.useState("125");
  const [fromUnit, setFrom] = React.useState("cm");
  const [toUnit, setTo] = React.useState("m");
  useLayer({ id: "skill-dialog", active: true, priority: LAYER_PRIORITY.MODAL, onEscape: close });
  const lookup = React.useRef(dispatch);
  React.useEffect(() => {
    let active = true;
    void lookup
      .current(async ({ send }) => Promise.all([send("skill.list"), send("skill.pins")]), { project: projectId })
      .then(data => {
        if (!active) return;
        setBusy(false);
        if (!data) {
          setFailed(true);
          return;
        }
        setCatalog(data[0]);
        setPins(data[1]);
      });
    return () => {
      active = false;
    };
  }, [projectId]);
  const revision = catalog?.skills[index];
  const current = pins.find(item => item.pin.skillId === revision?.skillId);
  const matches = revision && current && sameRevision(revision, current.pin);
  async function pin() {
    if (!revision || busy) return;
    const { sourceId, skillId, version, digest } = revision;
    if (sourceId !== "project" && sourceId !== "builtin") return;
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
    if (result) setPins(old => [...old.filter(item => item.pin.skillId !== skillId), result]);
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
            {failed && <p role="alert">{t("skills.failed")}</p>}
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
                    select(Number(e.target.value));
                    setReceipt(undefined);
                    setFailed(false);
                  }}
                >
                  {catalog.skills.map((s, i) => (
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
                    <button disabled={busy} data-testid="skill-pin" onClick={() => void pin()}>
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
