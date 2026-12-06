import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CompanionTunnelAdapter, parseTailscaleServeStatus, type TunnelExecFn } from "../src/companion/tunnel.js";

describe("CompanionTunnelAdapter Tailscale Serve provisioning", () => {
  it("reuses an existing Tailscale Serve route targeting localPort without mutating serve on start or stop", async () => {
    const commands: string[][] = [];
    const exec: TunnelExecFn = async (_bin, args) => {
      commands.push(args);
      if (args[0] === "status") {
        return {
          stdout: JSON.stringify({ BackendState: "Running", Self: { DNSName: "workstation.tailnet.ts.net." } }),
          stderr: "",
        };
      }
      if (args[0] === "serve" && args[1] === "status") {
        return {
          stdout: JSON.stringify({
            TCP: { "443": { HTTPS: true }, "8787": { HTTPS: true } },
            Web: {
              "workstation.tailnet.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8080" } } },
              "workstation.tailnet.ts.net:8787": { Handlers: { "/": { Proxy: "http://127.0.0.1:8787" } } },
            },
          }),
          stderr: "",
        };
      }
      throw new Error(`Unexpected command: ${args.join(" ")}`);
    };

    const hostChanges: Array<[string | null, string | null]> = [];
    const adapter = new CompanionTunnelAdapter({
      log: () => undefined,
      onRemoteHostChanged: (prev, next) => hostChanges.push([prev, next]),
      exec,
    });

    const snap = await adapter.start({ mode: "tailscale", localPort: 8787 });
    assert.equal(snap.tunnelStatus, "running");
    assert.equal(snap.remoteUrl, "https://workstation.tailnet.ts.net:8787");
    assert.deepEqual(hostChanges, [[null, "workstation.tailnet.ts.net"]]);
    assert.equal(commands.length, 2);

    await adapter.stop();
    assert.equal(commands.length, 2, "must not remove pre-existing serve routes on stop");
    assert.deepEqual(hostChanges, [
      [null, "workstation.tailnet.ts.net"],
      ["workstation.tailnet.ts.net", null],
    ]);
  });

  it("picks a non-colliding port when 443 is occupied and tears down only the managed port on stop", async () => {
    const commands: string[][] = [];
    const exec: TunnelExecFn = async (_bin, args) => {
      commands.push(args);
      if (args[0] === "status") {
        return {
          stdout: JSON.stringify({ BackendState: "Running", Self: { DNSName: "calderon-workstation.tail66f23f.ts.net." } }),
          stderr: "",
        };
      }
      if (args[0] === "serve" && args[1] === "status") {
        return {
          stdout: JSON.stringify({
            TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true }, "8888": { HTTPS: true } },
            Web: {
              "calderon-workstation.tail66f23f.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8080" } } },
              "calderon-workstation.tail66f23f.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8443" } } },
              "calderon-workstation.tail66f23f.ts.net:8888": { Handlers: { "/": { Proxy: "http://127.0.0.1:8888" } } },
            },
          }),
          stderr: "",
        };
      }
      if (args[0] === "serve" && args[1] === "--bg") {
        return { stdout: "", stderr: "" };
      }
      if (args[0] === "serve" && args[2] === "off") {
        return { stdout: "", stderr: "" };
      }
      throw new Error(`Unexpected command: ${args.join(" ")}`);
    };

    const adapter = new CompanionTunnelAdapter({
      log: () => undefined,
      onRemoteHostChanged: () => undefined,
      exec,
    });

    const snap = await adapter.start({ mode: "tailscale", localPort: 8787 });
    assert.equal(snap.tunnelStatus, "running");
    assert.equal(snap.remoteUrl, "https://calderon-workstation.tail66f23f.ts.net:8787");
    assert.deepEqual(commands[2], ["serve", "--bg", "--yes", "--https=8787", "http://127.0.0.1:8787"]);

    await adapter.stop();
    assert.deepEqual(commands[3], ["serve", "--https=8787", "off"]);
  });

  it("refuses to overwrite an occupied explicit tailscalePort", async () => {
    const exec: TunnelExecFn = async (_bin, args) => {
      if (args[0] === "status") {
        return {
          stdout: JSON.stringify({ BackendState: "Running", Self: { DNSName: "box.ts.net." } }),
          stderr: "",
        };
      }
      if (args[0] === "serve" && args[1] === "status") {
        return {
          stdout: JSON.stringify({
            TCP: { "443": { HTTPS: true } },
            Web: { "box.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8080" } } } },
          }),
          stderr: "",
        };
      }
      throw new Error(`Should not invoke serve --bg: ${args.join(" ")}`);
    };

    const adapter = new CompanionTunnelAdapter({
      log: () => undefined,
      onRemoteHostChanged: () => undefined,
      exec,
    });

    const snap = await adapter.start({ mode: "tailscale", localPort: 8787, tailscalePort: 443 });
    assert.equal(snap.tunnelStatus, "error");
    assert.match(snap.error ?? "", /port 443 is already in use.*127\.0\.0\.1:8080/);
  });

  it("returns error when Tailscale is not running", async () => {
    const exec: TunnelExecFn = async () => ({
      stdout: JSON.stringify({ BackendState: "NeedsLogin", Self: { DNSName: "" } }),
      stderr: "",
    });
    const adapter = new CompanionTunnelAdapter({
      log: () => undefined,
      onRemoteHostChanged: () => undefined,
      exec,
    });
    const snap = await adapter.start({ mode: "tailscale", localPort: 8787 });
    assert.equal(snap.tunnelStatus, "error");
    assert.match(snap.error ?? "", /NeedsLogin/);
  });

  it("parses empty or malformed serve status safely", () => {
    assert.deepEqual(parseTailscaleServeStatus("").routes, []);
    assert.equal(parseTailscaleServeStatus("not json").occupiedPorts.size, 0);
  });
});
