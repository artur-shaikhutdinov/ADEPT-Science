import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createWindowCommands } from "../apps/web/src/lib/windowCommands.ts";
import { useBanners } from "../apps/web/src/store/banners.ts";
import { ClientRpcError } from "../apps/web/src/transport/client.ts";
import { data, fakeHost, openTwoProjects, text } from "./web-command-fixture.ts";

// What the window does by itself when the host says that something has changed (#206).

beforeEach(() => {
  openTwoProjects();
  useBanners.setState(useBanners.getInitialState(), true);
});

const alert = () => useBanners.getState().alert;

function theWindow() {
  const host = fakeHost();
  const commands = createWindowCommands({
    client: () => host.client,
    t: text,
    page: {} as never,
    showInbox: () => {},
    configChanged: () => {},
  });
  return { host, commands };
}

test("results that cannot be read again are said in their project, and nothing is thrown", async () => {
  const { host, commands } = theWindow();
  const update = async (code: string, meanwhile = () => {}) => {
    const done = commands.updateResults("A");
    const { meta, fail } = await host.next("project.inspect");
    assert.equal(meta.projectId, "A");
    host.sent.splice(0);
    meanwhile();
    fail(new ClientRpcError({ version: 1, code, message: "why" } as never));
    await done;
  };
  await update("TRANSPORT_ERROR");
  assert.equal(alert(), null, "the window says already that the connection is lost");
  await update("CORRUPT_STORE");
  assert.deepEqual(alert(), {
    projectId: "A",
    text: text("center.resultsNotRead", { message: "hostError.CORRUPT_STORE (CORRUPT_STORE · why)" }),
  });
  useBanners.setState(useBanners.getInitialState(), true);
  await update("CORRUPT_STORE", () => data().openProject("B"));
  const { waiting } = useBanners.getState();
  assert.deepEqual([alert(), waiting], [null, []], "they are read again when the project is opened");
});
