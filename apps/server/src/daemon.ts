import { HostServer, resolveHostDir } from "./host.ts";

const hostDir = resolveHostDir(process.argv[2]);
try {
  const server = new HostServer(hostDir);
  await server.listen();
  process.disconnect?.();
} catch (error) {
  const message = (error as Error).message;
  if (process.send && !/database is (locked|busy)/i.test(message)) process.send(message);
  console.error(message);
  process.exitCode = 1;
  process.disconnect?.();
}
