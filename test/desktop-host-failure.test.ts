// What the desktop app says when the host did not start. The box itself needs Electron.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostFailureText } from "../apps/desktop/src/host-failure.ts";
import { HostConfigStore } from "../apps/server/src/config.ts";

function hostFolder(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-failure-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the text is in the language of the interface and has the reason and the folder", t => {
  const dir = hostFolder(t);
  const config = new HostConfigStore(dir);
  for (const [ui, title, text, folder] of [
    ["ru", "Не удалось запустить ADEPT Science", /^Хост ADEPT не запущен/, "Папка хоста: "],
    ["en", "ADEPT Science could not start", /^The ADEPT host is not running/, "Host folder: "],
  ] as const) {
    config.update({ languages: { ui } });
    const said = hostFailureText(new Error("listen EADDRINUSE: the address is in use"), dir);
    assert.equal(said.title, title);
    assert.match(said.content, text);
    assert.deepEqual(said.content.split("\n\n").slice(1), ["listen EADDRINUSE: the address is in use", folder + dir]);
  }
});

test("without usable settings the text is English, and the settings stay as they are", t => {
  const dir = hostFolder(t);
  const file = path.join(dir, "host-config.json");
  const english = () => assert.equal(hostFailureText("No", dir).title, "ADEPT Science could not start");
  english();
  for (const content of ["", "not JSON", "null", "{}", '{"languages":{"ui":"de"}}']) {
    fs.writeFileSync(file, content);
    english();
    assert.equal(fs.readFileSync(file, "utf8"), content);
    assert.deepEqual(fs.readdirSync(dir), ["host-config.json"]);
  }
  english();
  hostFailureText("No", path.join(dir, "none"));
  assert.equal(fs.existsSync(path.join(dir, "none")), false);
});
