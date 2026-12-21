import { Project } from "../packages/storage/src/index.ts";
import { HostServer } from "../apps/server/src/index.ts";

const [hostDir, root, point, eventKind] = process.argv.slice(2);
const server = new HostServer(
  hostDir,
  {},
  {
    projectFactory: projectRoot =>
      new Project(projectRoot, (phase, kind) => {
        if (phase === point && kind === (eventKind ?? (point === "intent" ? "RunRequested" : "ResultCommitted"))) {
          process.exit(73);
        }
      }),
  },
);
await server.listen();
server.openProject(root);
process.send?.("ready");
