import path from "node:path";
import {Project} from "./storage.ts";
import {serve} from "./service.ts";
const root=path.resolve(process.argv[2]);
try {
  serve(root,new Project(root));
  process.disconnect?.();
} catch (error) {
  const message=(error as Error).message;
  // Concurrent first opens may race for the lease. The other owner can serve both clients.
  if (process.send && !/database is (locked|busy)/i.test(message)) process.send(message);
  console.error(message);
  process.exitCode=1;
  process.disconnect?.();
}
