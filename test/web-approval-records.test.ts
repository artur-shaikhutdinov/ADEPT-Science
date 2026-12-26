// The approval cards and records as the chat draws them, without a browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { buildSync } from "esbuild";
import type { ApprovalView } from "../apps/web/src/lib/approvals.ts";
import type { Locale } from "../apps/web/src/i18n/index.ts";

type Props = Record<string, unknown>;
type Parts = Record<"ApprovalFold" | "InlineApprovals" | "LeftRail", (props: Props) => unknown> & {
  html: (part: (props: Props) => unknown, props: Props) => string;
};

/** The components are TSX, which Node does not read. */
const { ApprovalFold, InlineApprovals, LeftRail, html }: Parts = (() => {
  const { outputFiles } = buildSync({
    stdin: {
      contents: `
        import React from "react";
        import { renderToStaticMarkup } from "react-dom/server";
        export * from "./apps/web/src/components/InlineApproval.tsx";
        export * from "./apps/web/src/components/LeftRail.tsx";
        export const html = (part, props) => renderToStaticMarkup(React.createElement(part, props));`,
      resolveDir: path.resolve("."),
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
  });
  const module = { exports: {} };
  new Function("module", "exports", "require", outputFiles[0]!.text)(
    module,
    module.exports,
    createRequire(import.meta.url),
  );
  return module.exports as Parts;
})();

const answer = (approvalId: string, over: Partial<ApprovalView> = {}): ApprovalView => ({
  approvalId,
  turnId: "t1",
  toolName: "Bash",
  summary: `python fit.py ${approvalId}`,
  permissionMode: "supervised",
  pending: false,
  decision: "allow-session",
  automatic: "session",
  reason: "Session-wide approval active",
  decidedBy: "alice",
  decidedAt: "2026-12-21T10:00:00.000Z",
  ...over,
});

const count = (text: string, part: string) => text.split(part).length - 1;
const chat = (approvals: ApprovalView[], locale: Locale = "en") =>
  html(InlineApprovals, { locale, approvals, busy: new Set(), connected: true, onDecide: () => {} });

test("several automatic answers are one closed button that says how many it opens", () => {
  const one = chat([answer("a1")]);
  assert.deepEqual([count(one, "<button"), count(one, 'data-testid="approval-record"')], [0, 1]);
  const mode = { automatic: "full", reason: "Session mode is full" } as const;
  for (const [locale, over, title, hint] of [
    ["en", {}, "Allowed for the session (3)", "the host answered by itself"],
    ["en", mode, "Allowed by the mode full (3)", "the host answered by itself"],
    ["ru", {}, "Разрешено на сессию (3)", "хост ответил сам"],
    ["ru", mode, "Разрешено режимом full (3)", "хост ответил сам"],
  ] as const) {
    const text = chat(
      ["a1", "a2", "a3"].map(id => answer(id, over)),
      locale,
    );
    assert.match(text, /<button type="button"[^>]* aria-expanded="false"[^>]*>/);
    assert.ok(text.includes(`<strong>${title}</strong> <span class="muted">${hint}</span>`), text);
    assert.equal(count(text, "python fit.py"), 0, "what is closed is not drawn");
  }
  // Nobody allowed anything there, so one line says so, too.
  assert.match(chat([answer("a1", mode)]), /<strong>Allowed by the mode full<\/strong>/);
});

test("only a decision of the user has a name: an automatic answer or a revoked request has its time alone", () => {
  const time = (locale: Locale) => new Date("2026-12-21T10:00:00.000Z").toLocaleTimeString(locale);
  for (const locale of ["en", "ru"] as const) {
    for (const automatic of ["session", "full"] as const) {
      const one = chat([answer("a1", { automatic })], locale);
      const open = html(ApprovalFold, {
        ...{ locale, open: true, onToggle: () => {} },
        approvals: [answer("a1", { automatic }), answer("a2", { automatic })],
      });
      for (const [text, records] of [
        [one, 1],
        [open, 2],
      ] as const) {
        assert.equal(count(text, "alice"), 0, text);
        assert.equal(count(text, `<span class="muted mono">${time(locale)}</span>`), records, text);
      }
      assert.equal(count(chat([answer("a1", { automatic, decidedAt: undefined })], locale), "muted mono"), 0);
    }
    const revoked = chat([answer("a1", { decision: "revoked", automatic: undefined, reason: "Turn ended" })], locale);
    assert.equal(count(revoked, "alice"), 0, revoked);
    assert.equal(count(revoked, `<span class="muted mono">${time(locale)}</span>`), 1, revoked);
    // Also with the words of the host as the reason, and in an older journal, which does not say who answered.
    const user = chat([answer("a1", { automatic: undefined })], locale);
    assert.ok(user.includes(`alice · ${time(locale)}`), user);
  }
});

test("a record says that the Plan Gate still asks after Allow for the session, in EN and RU", () => {
  const user = { automatic: undefined, reason: undefined };
  for (const [locale, text] of [
    ["en", "Without an approved plan, the Plan Gate still asks each time."],
    ["ru", "Без одобренного плана Plan Gate всё равно спрашивает каждый раз."],
  ] as const) {
    const note = `<span class="muted" data-testid="approval-narrowed">${text}</span>`;
    assert.equal(count(chat([answer("a1", { ...user, narrowedBy: "plan-gate" })], locale), note), 1);
    assert.equal(count(chat([answer("a1", user)], locale), "approval-narrowed"), 0);
  }
});

test("a refusal and a request that waits stay in sight between automatic answers", () => {
  const text = chat([
    answer("a1"),
    answer("a2"),
    answer("no", { decision: "deny", automatic: undefined, reason: undefined }),
    answer("a3"),
    answer("a4"),
    answer("held", { pending: true, decision: undefined, automatic: undefined, summary: "[Plan Gate] make clean" }),
  ]);
  const order = ["(2)</strong>", "python fit.py no", "(2)</strong>", "[Plan Gate] make clean"];
  let at = -1;
  for (const part of order) assert.ok((at = text.indexOf(part, at + 1)) > 0, `${part} in its place`);
  assert.equal(count(text, 'data-testid="inline-approval"'), 1);
});

test("an open fold shows each answer in full, as its own line does", () => {
  const permissions = [{ access: "network" as const }, { access: "write" as const, path: "/data/a\u202Eb" }];
  const approvals = [
    answer("a1"),
    answer("a2", { toolName: "permissions", permissions, reason: "These permissions are allowed for the session" }),
  ];
  const text = html(ApprovalFold, { locale: "en", approvals, open: true, onToggle: () => {} });
  const [, id, list] = /<button type="button" id="([^"]+)"[^>]* aria-expanded="true" aria-controls="([^"]+)"/.exec(
    text,
  )!;
  assert.ok(text.includes(`<ul id="${list}" aria-labelledby="${id}" tabindex="0">`), text);
  for (const a of approvals) assert.ok(text.includes(`<li>${chat([a])}</li>`), a.approvalId);
  assert.match(text, /reading and writing: <bdi[^>]*>\/data\/a\[U\+202E\]b<\/bdi>/);
});

/** Needs You with one request. */
const rail = (payload: Props, locale: Locale) =>
  html(LeftRail, {
    ...{ locale, theme: "dark", width: 240, isOverlay: false, connected: true, approvalBusy: new Set() },
    ...{ projects: [], threads: [], outbox: [], pendingPlans: [], undoArchived: null, lastSyncedAt: null },
    inbox: [{ id: "p1::approval:a1", kind: "approval", projectId: "p1", projectRoot: "/p1", summary: "Look", payload }],
  });

test("the card, the record and Needs You name the environment of a request, unless it is the local one", () => {
  const permissions = [{ access: "read" as const, path: "/data/a" }];
  const asked = { toolName: "permissions", permissions, automatic: undefined };
  const command = { toolName: "commandExecution", automatic: undefined };
  const everywhere = (environment: string | null | undefined, locale: Locale, request: object = asked) => [
    chat([answer("a1", { ...request, environment, pending: true })], locale),
    chat([answer("a1", { ...request, environment })], locale),
    rail({ approvalId: "a1", ...request, ...(environment === undefined ? {} : { environment }) }, locale),
  ];
  const bdi = '<bdi dir="ltr" class="mono approval-permission-path">';
  for (const [environment, locale, text] of [
    ["gpu\u202Ebox", "en", `Environment, as the agent names it: ${bdi}gpu[U+202E]box</bdi>`],
    ["gpu-box", "ru", `Окружение, по словам агента: ${bdi}gpu-box</bdi>`],
    [null, "en", "Environment unknown: the agent gave no readable name for it."],
    [null, "ru", "Окружение неизвестно: агент не указал его в читаемом виде."],
  ] as const) {
    for (const [i, shown] of everywhere(environment, locale).entries()) {
      assert.ok(shown.includes(text), `${i} ${locale} ${environment}: ${shown}`);
      assert.ok(shown.indexOf(text) < shown.indexOf("/data/a"), "before the paths");
    }
    for (const [i, shown] of everywhere(environment, locale, command).entries()) {
      assert.ok(shown.includes(text), `command ${i} ${locale} ${environment}: ${shown}`);
      assert.doesNotMatch(shown, /Requested permissions|Запрошенные права/);
    }
  }
  for (const environment of ["local", undefined]) {
    for (const shown of everywhere(environment, "en")) {
      assert.ok(shown.includes("/data/a"));
      assert.equal(count(shown, "approval-environment"), 0, String(environment));
    }
    for (const shown of everywhere(environment, "en", command)) assert.equal(count(shown, "approval-permissions"), 0);
  }
});
