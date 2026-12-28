import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { dropOtherBanners, isShown, setAlert, setNotice, useBanners } from "../apps/web/src/store/banners.ts";
import { data, openTwoProjects } from "./web-command-fixture.ts";

beforeEach(() => {
  openTwoProjects();
  useBanners.setState(useBanners.getInitialState(), true);
});

const now = () => useBanners.getState();

test("an alert belongs to the project that is open when it comes, unless it names another one or none", () => {
  setAlert("a");
  assert.deepEqual(now().alert, { projectId: "A", text: "a" });
  setAlert("all", null);
  assert.deepEqual(now().alert, { projectId: null, text: "all" });
  setAlert("");
  assert.equal(now().alert, null);
});

test("the alert of a project that is not open waits for it, and leaves the one on the screen (#206)", () => {
  const onScreen = () => (isShown(now().alert, data().activeProjectId) ? now().alert!.text : null);
  const open = (projectId: string) => {
    data().openProject(projectId);
    dropOtherBanners(projectId);
  };
  setAlert("a");
  setAlert("b1", "B");
  setAlert("b2", "B");
  setAlert("b1", "B");
  assert.equal(onScreen(), "a");
  setAlert("");
  assert.equal(onScreen(), null, "it does not show in another project");
  open("B");
  assert.equal(onScreen(), "b1");
  setAlert("");
  assert.equal(onScreen(), "b2", "the next one comes when the first is closed");
  setAlert("");
  assert.equal(onScreen(), null, "each is shown once");

  setAlert("a", "A");
  setAlert("all", null);
  open("A");
  assert.equal(onScreen(), "all", "one that shows everywhere is not replaced either");
  setAlert("");
  assert.equal(onScreen(), "a");
});

test("a banner shows in its project only, and one without a project everywhere", () => {
  const shown = (projectId: string | null, open: string | null) => isShown({ projectId, text: "x" }, open);
  assert.deepEqual([shown("A", "A"), shown("A", "B"), shown("A", null)], [true, false, false]);
  assert.deepEqual([shown(null, "A"), shown(null, null), isShown(null, "A")], [true, true, false]);
});

test("the button of a notice goes with it", () => {
  const action = { label: "Open", testId: "open", run: () => {} };
  setNotice("ready", null, action);
  assert.deepEqual(now().notice, { projectId: null, text: "ready", action });
  setNotice("next");
  assert.deepEqual(now().notice, { projectId: "A", text: "next" });
  setNotice("", null, action);
  assert.equal(now().notice, null);
});

test("opening a project takes away what was said about another one, and nothing else", () => {
  setAlert("a");
  setNotice("all", null);
  data().openProject("B");
  dropOtherBanners("B");
  assert.deepEqual(now(), { alert: null, waiting: [], notice: { projectId: null, text: "all" } });
  setAlert("b");
  dropOtherBanners("B");
  assert.equal(now().alert?.text, "b");
});
