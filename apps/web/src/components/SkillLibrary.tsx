import React from "react";
import type { SkillLibraryReply } from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale } from "../i18n/index.ts";

export function SkillLibrary({
  projectId,
  locale,
  refresh,
}: {
  projectId: string;
  locale: Locale;
  refresh: () => void;
}) {
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  const manage = window.adeptDesktop?.skillLibrary;
  const [id, identify] = React.useState("");
  const [url, source] = React.useState("");
  const [copy, allow] = React.useState(false);
  const [busy, wait] = React.useState(false);
  const [reply, display] = React.useState<SkillLibraryReply>();
  const [failed, fail] = React.useState(false);
  if (!manage) return null;
  const preview = reply?.kind === "preview" ? reply : undefined;
  async function submit(local = false) {
    if (!manage || busy) return;
    wait(true);
    fail(false);
    try {
      const answer = await manage(
        projectId,
        preview
          ? { kind: "activate", reviewDigest: preview.reviewDigest }
          : local
            ? { kind: "preview", id, allowCopy: copy }
            : { kind: "preview", id, remote: url, allowCopy: copy },
      );
      if (!answer.ok) throw Error();
      if (answer.result.kind === "cancelled") return;
      display(answer.result);
      if (answer.result.kind === "activated") refresh();
    } catch {
      display(undefined);
      fail(true);
    } finally {
      wait(false);
    }
  }
  return (
    <details>
      <summary data-testid="skill-library">{t("skills.library")}</summary>
      <fieldset
        data-testid="skill-review"
        disabled={busy}
        style={{ display: "grid", gap: 8, minWidth: 0, border: 0, padding: 8 }}
        onChange={() => {
          display(undefined);
          fail(false);
        }}
      >
        <label>
          {t("skills.libraryId")}{" "}
          <input
            data-testid="library-id"
            autoComplete="off"
            maxLength={80}
            value={id}
            onChange={e => identify(e.target.value.trim())}
          />
        </label>
        <label>
          {t("skills.repository")}{" "}
          <input
            data-testid="library-remote"
            style={{ width: "100%" }}
            autoComplete="off"
            maxLength={2048}
            value={url}
            onChange={e => source(e.target.value)}
          />
        </label>
        <label>
          <input type="checkbox" checked={copy} onChange={e => allow(e.target.checked)} /> {t("skills.libraryCopy")}
        </label>
        {preview && (
          <>
            <code>
              {preview.previousCommit ?? "—"} → {preview.commit}
            </code>
            <p>
              {t("skills.libraryCopy")} · {preview.previousCopy == null ? "—" : preview.previousCopy ? "✓" : "×"} →{" "}
              {copy ? "✓" : "×"}
            </p>
            {preview.changes.map(c => (
              <section key={c.skillId}>
                <strong>
                  {c.change === "removed" ? "−" : c.change === "added" ? "+" : "Δ"} {c.skillId}
                </strong>
                {c.addedPermissions.map(p => (
                  <div key={p}>
                    + {t("skills.access")} · {p}
                  </div>
                ))}
                {c.removedPermissions.map(p => (
                  <div key={p}>
                    − {t("skills.access")} · {p}
                  </div>
                ))}
                {c.addedFiles.map(f => (
                  <div key={f}>+ {f}</div>
                ))}
                {c.modifiedFiles.map(f => (
                  <div key={f}>Δ {f}</div>
                ))}
                {c.removedFiles.map(f => (
                  <div key={f}>− {f}</div>
                ))}
              </section>
            ))}
            {preview.skills.map(s => (
              <details key={s.skillId}>
                <summary>
                  {s.manifest.title} · {s.version}
                </summary>
                <p>
                  {t("skills.inputs")} · {s.manifest.inputs.join(", ")} → {s.manifest.outputs.join(", ")}
                </p>
                <p>
                  {t("skills.access")} · {s.manifest.permissions.join(", ") || "—"}
                </p>
                {s.files.map(f => (
                  <div key={f.path}>
                    {f.path} · <code>{f.digest}</code>
                  </div>
                ))}
              </details>
            ))}
            <code>SHA-256 · {preview.reviewDigest}</code>
          </>
        )}
        {failed && <p role="alert">{t("skills.libraryError")}</p>}
        {reply?.kind === "activated" && (
          <p data-testid="library-active" role="status">
            ✓ {reply.commit}
          </p>
        )}
        <button
          data-testid={preview ? "library-confirm" : "library-preview"}
          type="button"
          disabled={busy || (!preview && !url.trim()) || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(id)}
          onClick={() => void submit()}
        >
          {busy ? "…" : t(preview ? "skills.activateLibrary" : "skills.previewLibrary")}
        </button>
        {!preview && (
          <button
            data-testid="library-local"
            type="button"
            disabled={busy || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(id)}
            onClick={() => void submit(true)}
          >
            {t("skills.localFolder")}
          </button>
        )}
      </fieldset>
    </details>
  );
}
