import type { HostConfig } from "../domain/config.js";

/**
 * What `Bun.serve` needs to open the HTTP port, and the words for it in logs and errors.
 * Without BIND_ADDRESS that is every interface of the machine.
 */
export const tcpListenerOf = ({ BIND_ADDRESS, PORT }: Pick<HostConfig, "BIND_ADDRESS" | "PORT">) => ({
  options: { port: PORT, ...(BIND_ADDRESS === undefined ? {} : { hostname: BIND_ADDRESS }) },
  /** `port` is the one that was opened, when it is known: PORT can be 0 in a test. */
  describe: (port = PORT): string => (BIND_ADDRESS === undefined ? `port ${port}` : `address ${BIND_ADDRESS}, port ${port}`),
});
