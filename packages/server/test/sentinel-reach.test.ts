import assert from "node:assert/strict";
import { createServer, type Server } from "node:net";
import { describe, it } from "node:test";
import { DEFAULT_ENDPOINTS, MIN_ENDPOINTS, parseEndpoint, tcpConnect, TcpReach, validEndpoint, type Connect } from "../src/sentinel/reach.js";

/** The second proof that the internet is down: a plain TCP connection to public addresses, and the rules for which addresses may be asked. */

describe("the addresses of the internet check", () => {
  it("are two public resolvers by default", () => {
    assert.deepEqual([...DEFAULT_ENDPOINTS], ["1.1.1.1:443", "8.8.8.8:443"]);
    assert.ok(DEFAULT_ENDPOINTS.length >= MIN_ENDPOINTS);
    for (const endpoint of DEFAULT_ENDPOINTS) assert.equal(validEndpoint(endpoint), true);
  });

  it("accept a public IPv4 address with a port, including the edges of the ranges that are not public", () => {
    for (const text of ["1.1.1.1:443", "8.8.8.8:443", "9.9.9.9:53", "208.67.222.222:443", "1.0.0.1:80", "93.184.216.34:65535", "172.15.255.255:443", "172.32.0.1:443", "100.63.255.255:443", "100.128.0.1:443", "198.17.255.255:443", "198.20.0.1:443", "192.0.1.1:443", "169.253.1.1:443", "169.255.1.1:443", "11.0.0.1:443", "126.255.255.255:443", "128.0.0.1:443", "223.255.255.255:443"]) {
      assert.deepEqual(parseEndpoint(text), { host: text.split(":")[0], port: Number(text.split(":")[1]) }, text);
    }
  });

  it("refuse anything that is not one: a name, IPv6, a port out of range, leading zeros, extra text, and what is not text", () => {
    const refused: unknown[] = ["example.com:443", "1.1.1.1", "1.1.1.1:", "1.1.1.1:0", "1.1.1.1:65536", "1.1.1.1:0443", "01.1.1.1:443", "1.1.1.256:443", "1.1.1:443", "[::1]:443", " 1.1.1.1:443", "1.1.1.1:443 ", "1.1.1.1:443/x", "1.1.1.1:+443", "1.1.1.1:4e3", "1.1.1.1:443\n", "http://1.1.1.1:443", "", 443, null, undefined, ["1.1.1.1:443"], { host: "1.1.1.1" }];
    for (const text of refused) assert.equal(parseEndpoint(text), null, JSON.stringify(text));
  });

  it("refuse an address that is not on the public internet, because it would answer when the internet does not", () => {
    for (const address of ["0.0.0.0", "0.255.255.255", "10.0.0.1", "10.255.255.255", "100.64.0.1", "100.127.255.255", "127.0.0.1", "127.255.255.255", "169.254.1.1", "172.16.0.1", "172.31.255.255", "192.0.0.1", "192.0.2.1", "192.168.0.1", "192.168.255.255", "198.18.0.1", "198.19.255.255", "198.51.100.1", "203.0.113.1", "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255"]) {
      assert.equal(parseEndpoint(`${address}:443`), null, address);
    }
  });
});

describe("the TCP check", () => {
  const scripted = (answers: Record<string, boolean | "throw">): { connect: Connect; calls: string[] } => {
    const calls: string[] = [];
    return {
      calls,
      connect: async (host, port) => {
        const key = `${host}:${port}`;
        calls.push(key);
        const answer = answers[key] ?? false;
        if (answer === "throw") throw new Error("socket error");
        return answer;
      },
    };
  };

  it("says connected as soon as one address accepts, and tries no more", async () => {
    const first = scripted({ "1.1.1.1:443": true, "8.8.8.8:443": false });
    assert.equal(await new TcpReach({ connect: first.connect }).check(DEFAULT_ENDPOINTS), "connected");
    assert.deepEqual(first.calls, ["1.1.1.1:443"]);
    const second = scripted({ "1.1.1.1:443": false, "8.8.8.8:443": true });
    assert.equal(await new TcpReach({ connect: second.connect }).check(DEFAULT_ENDPOINTS), "connected", "one that connects means the internet is up, whichever it is");
    assert.deepEqual(second.calls, ["1.1.1.1:443", "8.8.8.8:443"]);
  });

  it("says failed only when at least two public addresses were tried and every one failed, a connection that throws counting as a failure", async () => {
    const none = scripted({});
    assert.equal(await new TcpReach({ connect: none.connect }).check(DEFAULT_ENDPOINTS), "failed");
    assert.deepEqual(none.calls, ["1.1.1.1:443", "8.8.8.8:443"], "each address was tried");
    const broken = scripted({ "1.1.1.1:443": "throw", "8.8.8.8:443": "throw" });
    assert.equal(await new TcpReach({ connect: broken.connect }).check(DEFAULT_ENDPOINTS), "failed");
  });

  it("concludes nothing from fewer than two usable addresses, and never tries an address that is not public", async () => {
    const fake = scripted({});
    const reach = new TcpReach({ connect: fake.connect });
    assert.equal(await reach.check([]), "untried");
    assert.equal(await reach.check(["1.1.1.1:443"]), "untried", "one address that fails proves nothing");
    assert.equal(await reach.check(["10.0.0.1:443", "192.168.1.1:443", "example.com:443"]), "untried");
    assert.equal(await reach.check(["10.0.0.1:443", "8.8.8.8:443"]), "untried", "the private one is not tried and is not counted");
    assert.deepEqual(fake.calls, ["1.1.1.1:443", "8.8.8.8:443"], "only the two public addresses were ever asked");
  });

  it("gives each address the time it was configured with", async () => {
    const seen: number[] = [];
    const reach = new TcpReach({ connect: async (_host, _port, timeoutMs) => (seen.push(timeoutMs), false), timeoutMs: 1234 });
    await reach.check(DEFAULT_ENDPOINTS);
    assert.deepEqual(seen, [1234, 1234]);
    seen.length = 0;
    await new TcpReach({ connect: async (_host, _port, timeoutMs) => (seen.push(timeoutMs), false) }).check(DEFAULT_ENDPOINTS);
    assert.deepEqual(seen, [2500, 2500]);
  });

  it("opens a real TCP connection and closes it without sending a byte, and fails fast when nobody listens", async () => {
    const received: number[] = [];
    let connections = 0;
    let closed = false;
    const server: Server = createServer((socket) => {
      connections++;
      socket.on("data", (chunk) => received.push(chunk.length));
      socket.on("close", () => (closed = true));
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      assert.equal(await tcpConnect("127.0.0.1", port, 2000), true);
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(connections, 1);
      assert.deepEqual(received, [], "nothing was sent");
      assert.equal(closed, true, "and the connection was closed");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    assert.equal(await tcpConnect("127.0.0.1", port, 2000), false, "nobody listens any more");
  });

  it("gives up after the time it is given on an address that never answers", async () => {
    const started = Date.now();
    // A documentation address: it is not routed anywhere, so the connection either times out or is refused at once. Both are a failure.
    assert.equal(await tcpConnect("192.0.2.1", 443, 300), false);
    assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`);
  });
});
