import { describe, expect, it } from "bun:test";
import { tcpListenerOf } from "../tcp-listener.js";

describe("tcpListenerOf", () => {
  it.each([
    [undefined, "port 3000", "http://localhost:3000"],
    ["0.0.0.0", "address 0.0.0.0, port 3000", "http://localhost:3000"],
    ["::", "address ::, port 3000", "http://localhost:3000"],
    ["127.0.0.1", "address 127.0.0.1, port 3000", "http://127.0.0.1:3000"],
    ["192.0.2.1", "address 192.0.2.1, port 3000", "http://192.0.2.1:3000"],
    ["2001:db8::1", "address 2001:db8::1, port 3000", "http://[2001:db8::1]:3000"],
  ])("BIND_ADDRESS %p is described as %p and reached at %p", (BIND_ADDRESS, description, selfUrl) => {
    const listener = tcpListenerOf({ BIND_ADDRESS, PORT: 3000 });
    expect(listener.describe()).toBe(description);
    expect(listener.selfUrl).toBe(selfUrl);
    expect(new URL(listener.selfUrl).port).toBe("3000");
    expect(listener.options).toEqual(BIND_ADDRESS === undefined ? { port: 3000 } : { port: 3000, hostname: BIND_ADDRESS });
  });

  it("leaves the hostname out when it is unset, so Bun keeps its own default", () => {
    expect("hostname" in tcpListenerOf({ BIND_ADDRESS: undefined, PORT: 3000 }).options).toBe(false);
  });
});
