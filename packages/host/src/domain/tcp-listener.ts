import type { HostConfig } from "./config.js";

/** Addresses that mean every interface. */
const WILDCARDS: ReadonlySet<string> = new Set(["0.0.0.0", "::"]);

/** Everything that follows from where the HTTP port is opened. Without BIND_ADDRESS that is every interface of the machine. Pure. */
export const tcpListenerOf = ({ BIND_ADDRESS, PORT }: Pick<HostConfig, "BIND_ADDRESS" | "PORT">) => ({
  /** For `Bun.serve`. */
  options: { port: PORT, ...(BIND_ADDRESS === undefined ? {} : { hostname: BIND_ADDRESS }) },
  /** For logs and errors. `port` is the one that was opened, when it is known: PORT can be 0 in a test. */
  describe: (port = PORT): string => (BIND_ADDRESS === undefined ? `port ${port}` : `address ${BIND_ADDRESS}, port ${port}`),
  /** Where this machine reaches the host itself. */
  selfUrl: `http://${selfHostOf(BIND_ADDRESS)}:${PORT}`,
});

const selfHostOf = (address: string | undefined): string => {
  if (address === undefined || WILDCARDS.has(address)) return "localhost";
  return address.includes(":") ? `[${address}]` : address;
};
