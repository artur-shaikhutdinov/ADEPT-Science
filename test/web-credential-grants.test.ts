// The approval of the keys of a custom agent as the settings draw it, without a browser: the host judges it, and the
// window says why an agent gets no keys, shows what would be approved and offers it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { buildSync } from "esbuild";
import type { CredentialGrantCheck, CredentialGrantProblem } from "../packages/contracts/src/index.ts";
import type { Locale, Translate } from "../apps/web/src/i18n/index.ts";

type Element = { props: Record<string, unknown> } | Element[] | string | null | undefined | boolean;
type Parts = {
  SettingsView: (props: Record<string, unknown>) => Element;
  startError: (t: Translate, error: unknown) => string;
  translate: (locale: Locale, ...args: Parameters<Translate>) => string;
  ClientRpcError: new (failure: object) => Error;
  /** The page as text, and what `onUpdateSecurityPolicy` gets when its button is pressed. */
  draw: (props: Record<string, unknown>) => { html: string; press: (label: string) => void };
};

/** The components are TSX, which Node does not read. */
const { startError, translate, ClientRpcError, draw }: Parts = (() => {
  const { outputFiles } = buildSync({
    stdin: {
      contents: `
        import React from "react";
        import { renderToStaticMarkup } from "react-dom/server";
        import { SettingsView } from "./apps/web/src/components/SettingsView.tsx";
        export * from "./apps/web/src/lib/startError.ts";
        export * from "./apps/web/src/i18n/index.ts";
        export { ClientRpcError } from "./apps/web/src/transport/client.ts";
        const buttons = (node, found = []) => {
          if (Array.isArray(node)) node.forEach(child => buttons(child, found));
          else if (node?.props) {
            if (node.type === "button") found.push(node.props);
            buttons(node.props.children, found);
          }
          return found;
        };
        export const draw = props => {
          let page;
          const Root = () => (page = SettingsView(props));
          const html = renderToStaticMarkup(React.createElement(Root));
          return { html, press: label => buttons(page).find(b => b.children === label).onClick() };
        };`,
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

const PROBLEMS: Record<CredentialGrantProblem, Record<Locale, string>> = {
  missing: { en: "Not approved", ru: "Не одобрено" },
  keys: {
    en: "Asks for another key — re-approval required",
    ru: "Запрошен ещё один ключ — нужно повторное одобрение",
  },
  executable: {
    en: "Executable changed — re-approval required",
    ru: "Исполняемый файл изменился — нужно повторное одобрение",
  },
  "executable-unknown": {
    en: "Approved without a check of its executable — re-approval required",
    ru: "Одобрено без проверки исполняемого файла — нужно повторное одобрение",
  },
  "executable-unchecked": {
    en: "Executable is missing, cannot be read or is over 256 MB — it cannot be approved",
    ru: "Исполняемый файл не найден, не читается или больше 256 МБ — одобрить его нельзя",
  },
  arguments: {
    en: "Arguments changed — re-approval required",
    ru: "Аргументы изменились — нужно повторное одобрение",
  },
  "arguments-unknown": {
    en: "Approved without its arguments — re-approval required",
    ru: "Одобрено без учёта аргументов — нужно повторное одобрение",
  },
};
const GRANT = { en: "Grant access", ru: "Выдать доступ" };
const APPROVED = { en: "Approved", ru: "Одобрено" };

const check = (problem: CredentialGrantProblem | null): CredentialGrantCheck => ({
  problem,
  executable: "node",
  arguments: ["C:\\my agents\\agent.mjs", "--acp", "", 'a "b"'],
  executableDigest: problem === "executable-unchecked" ? null : "b".repeat(64),
  argumentsDigest: "a".repeat(64),
});

function page(
  t: { after: (fn: () => void) => void },
  locale: Locale,
  credentialGrant?: CredentialGrantCheck,
  more = {},
) {
  const sent: Record<string, unknown>[] = [];
  Object.assign(globalThis, { window: { adeptDesktop: { setSecret() {} } } });
  t.after(() => Reflect.deleteProperty(globalThis, "window"));
  const agent = { id: "acp:mine", name: "Mine", builtin: false, envRefs: ["MY_KEY", "OTHER"] };
  const drawn = draw({
    locale,
    isDesktop: true,
    activeTab: "credentials",
    harnesses: [agent, { ...agent, id: "acp:keyless", name: "Keyless", envRefs: [] }],
    probeMap: { [agent.id]: { cliStatus: "found", authStatus: "ready", credentialGrant } },
    onUpdateSecurityPolicy: (patch: Record<string, unknown>) => sent.push(patch),
    ...more,
  });
  const row = drawn.html.split('data-testid="grant-row-acp:mine"')[1] ?? assert.fail("no row for the agent");
  return { ...drawn, row, sent };
}

test("the settings say why an agent gets no keys, show its command, and offer the approval of exactly that", t => {
  for (const locale of ["en", "ru"] as const) {
    for (const [problem, text] of Object.entries(PROBLEMS)) {
      const { row, press, sent } = page(t, locale, check(problem as CredentialGrantProblem));
      assert.ok(row.includes(`<span class="pill warn">${text[locale]}</span>`), `${problem} in ${locale}`);
      assert.ok(
        row.includes("node &quot;C:\\my agents\\agent.mjs&quot; --acp &quot;&quot; &quot;a \\&quot;b\\&quot;&quot;<"),
        "the command",
      );
      if (problem === "executable-unchecked") {
        assert.ok(!row.includes(GRANT[locale]), "an approval would not help");
        continue;
      }
      assert.ok(row.includes(GRANT[locale]));
      press(GRANT[locale]);
      const { grantedAt, ...grant } = (sent[0]!.profileCredentialGrants as Record<string, Record<string, unknown>>)[
        "acp:mine"
      ]!;
      assert.equal(typeof grantedAt, "string");
      assert.deepEqual(grant, {
        envRefs: ["MY_KEY", "OTHER"],
        executableDigest: "b".repeat(64),
        argumentsDigest: "a".repeat(64),
      });
    }
    const { row, html } = page(t, locale, check(null));
    assert.ok(row.includes(`<span class="pill ok">${APPROVED[locale]}</span>`));
    assert.ok(!row.includes(GRANT[locale]));
    assert.ok(!html.includes("grant-row-acp:keyless"));
  }
});

test("an approval can be taken back wherever there is one, also without the desktop app", t => {
  const names = { en: "Revoke the access of Mine to its keys", ru: "Отозвать доступ агента Mine к ключам" };
  const labels = { en: "Revoke", ru: "Отозвать" };
  const grant = { envRefs: ["MY_KEY"], executableDigest: null, argumentsDigest: null, grantedAt: "x" };
  for (const locale of ["en", "ru"] as const) {
    const button = `<button type="button" class="ghost" aria-label="${names[locale]}">${labels[locale]}</button>`;
    const revoked: string[] = [];
    const drawn = (grants: object, checked?: CredentialGrantCheck, isDesktop = true) =>
      page(t, locale, checked, {
        isDesktop,
        hostConfig: { meta: { revision: 1 }, profileCredentialGrants: grants },
        onRevokeGrant: (id: string) => revoked.push(id),
      });
    const mine = { "acp:mine": grant };
    // Also when it no longer fits, when it cannot be given again, and before the host has judged it.
    for (const checked of [check(null), check("arguments"), check("executable-unchecked"), undefined]) {
      for (const isDesktop of [true, false]) {
        const { row, press } = drawn(mine, checked, isDesktop);
        assert.ok(row.includes(button), row);
        press(labels[locale]);
        assert.deepEqual(revoked.splice(0), ["acp:mine"]);
      }
    }
    for (const grants of [{}, { "acp:keyless": grant }]) {
      const { html } = drawn(grants, check("missing"));
      assert.ok(!html.includes(labels[locale] + "<"));
    }
  }
});

test("a command that would look like another one is shown with a mark for each such character", t => {
  const args = ["safe.mjs\u202e sjm.live", "a  b", "x\ny", "z\u200b"];
  const { row } = page(t, "en", { ...check("missing"), arguments: args });
  const shown = "node &quot;safe.mjs[U+202E] sjm.live&quot; &quot;a  b&quot; x[U+000A]y z[U+200B]<";
  assert.ok(row.includes(shown), row);
  assert.match(row, /white-space:pre-wrap/);
});

test("without an answer of the host nothing can be approved, and in a browser nothing at all", t => {
  const unknown = page(t, "en");
  assert.ok(!unknown.row.includes("pill") && !unknown.row.includes(GRANT.en));
  const browser = page(t, "en", check("arguments"), { isDesktop: false });
  assert.ok(browser.row.includes(PROBLEMS.arguments.en) && !browser.row.includes(GRANT.en));
});

test("a start that lacks the approval says in the language of the window why, and where to approve", () => {
  const error = (details?: unknown) =>
    new ClientRpcError({ version: 1, code: "APPROVAL_REQUIRED", message: "as the host says", details });
  for (const locale of ["en", "ru"] as const) {
    const t: Translate = (key, vars) => translate(locale, key, vars);
    for (const [grantProblem, text] of Object.entries(PROBLEMS)) {
      const shown = startError(t, error({ profileId: "acp:mine", grantProblem }));
      for (const part of ["acp:mine", text[locale]]) assert.ok(shown.includes(part), shown);
      assert.equal(shown.includes(t("settings.tabCredentials")), grantProblem !== "executable-unchecked", shown);
    }
    for (const details of [undefined, null, {}, { grantProblem: "from a newer host" }]) {
      const shown = startError(t, error(details));
      assert.equal(shown, `${t("hostError.APPROVAL_REQUIRED")} (APPROVAL_REQUIRED · as the host says)`);
    }
  }
});

test("the settings name the log file of the host, once the host has said where it is (#206)", () => {
  const props = {
    ...{ locale: "ru", activeTab: "shortcuts", connection: "connected", harnesses: [], probeMap: {} },
    ...{ onBack: () => {}, onSelectTab: () => {} },
  };
  assert.ok(!draw(props).html.includes("host.log"));
  assert.ok(
    draw({ ...props, hostDir: "C:\\Users\\me\\.adept\\host" }).html.includes("C:\\Users\\me\\.adept\\host\\host.log"),
  );
  assert.ok(draw({ ...props, hostDir: "/home/me/.adept/host" }).html.includes(">/home/me/.adept/host/host.log<"));
});
