// A receipt names the environment of the process that computed it, the journal names it before the run, and Python starts
// once for both. A small worker stands in for science_worker.py: it reports its process ID as a version.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ServiceError } from "../packages/contracts/src/index.ts";
import { runOscillatorWorkflow, ScienceWorkerClient } from "../packages/science/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

// Python code. It notes each start and each action, and does what the files in its folder say.
const WORKER = `
import json, os, sys

def has(name):
    return os.path.exists(os.path.join(os.environ['ADEPT_TEST_WORKER'], name))

def note(text):
    with open(os.path.join(os.environ['ADEPT_TEST_WORKER'], 'log'), 'a') as log:
        log.write(text + '\\n')

note('start')

def main():
    request = json.load(sys.stdin)
    note(request['action'])
    if has('fail-' + request['action']):
        raise ValueError('No ' + request['action'])
    if request['action'] == 'environment':
        print(json.dumps({'python': str(os.getpid()), 'numpy': '2' if has('upgraded') else '1'}))
    else:
        axis = [0, 1]
        print(json.dumps({
            'period': os.getpid(), 'svg': '<svg/>',
            'samples': {'t': axis, 'x': axis, 'v': axis, 'reference': axis, 'residual': axis},
            'checks': [{'name': 'ODE \\u2028 \\u0416', 'engine': 'ode', 'criterion': 'none', 'observed': 0, 'passed': True, 'blocking': True}],
        }))

if __name__ == '__main__':
    main()
`;

function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-run-environment-"));
  const workerPath = path.join(dir, "worker.py");
  fs.writeFileSync(workerPath, WORKER);
  process.env.ADEPT_TEST_WORKER = dir;
  const project = new Project(path.join(dir, "project"));
  t.after(() => {
    project.close();
    delete process.env.ADEPT_TEST_WORKER;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const log = () => fs.readFileSync(path.join(dir, "log"), "utf8").trim().split(/\r?\n/);
  const say = (name: string) => fs.writeFileSync(path.join(dir, name), "");
  return { project, worker: new ScienceWorkerClient({ workerPath }), log, say };
}

test("each run records the versions of the process that computes it, and Python starts once for it", async t => {
  const { project, worker, log, say } = setup(t);
  const run = async (attemptId: string) => {
    const { manifest } = await runOscillatorWorkflow(project, { attemptId, stiffnessNm: 4 }, worker);
    const [period] = manifest.artifacts;
    assert.ok(period.kind === "quantity" && manifest.environmentDigest);
    const environment = JSON.parse(project.bytes(manifest.environmentDigest).toString());
    assert.equal(environment.python, String(period.value), "the same process");
    return environment.numpy;
  };
  assert.equal(await run("R1"), "1");
  // The user upgrades numpy while the host runs on.
  say("upgraded");
  assert.equal(await run("R2"), "2");
  assert.deepEqual(log(), ["start", "environment", "oscillator.solve", "start", "environment", "oscillator.solve"]);
});

test("the journal names the environment before the run starts", async t => {
  const { project, worker, log } = setup(t);
  const commit = project.commit.bind(project);
  t.mock.method(project, "commit", (event: Parameters<Project["commit"]>[0]) => {
    // Time for a run that would not wait.
    if (event.type === "RunRequested") {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      assert.deepEqual(log(), ["start", "environment"]);
    }
    return commit(event);
  });
  await runOscillatorWorkflow(project, { attemptId: "R1", stiffnessNm: 4 }, worker);
  assert.deepEqual(log(), ["start", "environment", "oscillator.solve"]);
});

test("a run that the journal refuses does not start", async t => {
  const { project, worker, log } = setup(t);
  const refusal = new ServiceError("CORRUPT_STORE", "Journal not writable");
  t.mock.method(project, "commit", () => {
    throw refusal;
  });
  await assert.rejects(runOscillatorWorkflow(project, { attemptId: "R1", stiffnessNm: 4 }, worker), err => {
    assert.equal(err, refusal);
    return true;
  });
  assert.deepEqual(log(), ["start", "environment"]);
});

test("without the versions nothing is recorded; a run that fails stays in the journal without a result", async t => {
  const { project, worker, log, say } = setup(t);
  const run = () => runOscillatorWorkflow(project, { attemptId: "R1", stiffnessNm: 4 }, worker);
  say("fail-environment");
  await assert.rejects(run(), /Science worker 'oscillator\.solve' failed: [^]*ValueError: No environment/);
  assert.deepEqual([...project.events], []);
  assert.deepEqual(log(), ["start", "environment"]);

  fs.rmSync(path.join(path.dirname(worker.workerPath), "fail-environment"));
  say("fail-oscillator.solve");
  await assert.rejects(run(), /Science worker 'oscillator\.solve' failed: [^]*ValueError: No oscillator\.solve/);
  assert.deepEqual(
    project.events.map(e => e.type),
    ["TargetChanged", "RunRequested"],
  );
  assert.equal(project.results.size, 0);
});

test("the real worker states the same versions before a run as alone, and gives the same answer", async t => {
  const { project } = setup(t);
  const worker = new ScienceWorkerClient();
  const params = { stiffnessNm: 9 };
  let before: unknown;
  const [alone, environment, answer] = await Promise.all([
    worker.solveOscillator(params),
    worker.environment(),
    worker.solveOscillator(params, versions => (before = versions)),
  ]);
  assert.equal(project.json(before), project.json(environment));
  assert.deepEqual(answer, alone);
});
