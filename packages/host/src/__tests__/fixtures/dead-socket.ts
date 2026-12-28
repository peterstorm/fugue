import { existsSync } from "node:fs";

/** Leave the socket file of a process that was killed while it listened on `path`. */
export const leaveDeadSocket = async (path: string): Promise<void> => {
  const script = "Bun.serve({ unix: process.argv[1], fetch: () => new Response() }); console.log('listening');";
  const child = Bun.spawn([process.execPath, "-e", script, path], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const { done } = await child.stdout.getReader().read();
  child.kill("SIGKILL");
  await child.exited;
  if (done || !existsSync(path)) throw new Error(`no dead socket was left at ${path}`);
};
