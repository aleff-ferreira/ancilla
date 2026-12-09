import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  collectLocalHardware,
  discoverLocalModelServers,
  discoverProvidersSnapshot,
  discoverTailnetFleet,
  extractModelMetadataFromOpenAiPayload,
  parseNvidiaSmiCsv,
  type FleetExecFn,
  type FleetHttpProbeFn,
} from "../src/companion/fleet.js";
import { handleCompanion, type CompanionRouteHost } from "../src/companion/routes.js";

describe("Companion Tailscale fleet discovery and local hardware telemetry", () => {
  it("parses nvidia-smi CSV lines into GPU summaries", () => {
    const csv = [
      "0, NVIDIA GeForce RTX 4090, 20180, 24564, 14, 54, 62.4",
      "1, NVIDIA GeForce RTX 4090, 22337, 24564, 0, 46, 20.12",
      "bad,line",
    ].join("\n");
    const gpus = parseNvidiaSmiCsv(csv);
    assert.equal(gpus.length, 2);
    assert.deepEqual(gpus[0], {
      index: 0,
      name: "NVIDIA GeForce RTX 4090",
      memoryUsedMiB: 20180,
      memoryTotalMiB: 24564,
      utilizationPct: 14,
      temperatureC: 54,
      powerDrawW: 62.4,
    });
    assert.equal(gpus[1]?.index, 1);
    assert.equal(gpus[1]?.powerDrawW, 20.1);
  });

  it("falls back cleanly to gpus: [] when nvidia-smi is unavailable", async () => {
    const exec: FleetExecFn = async () => {
      throw new Error("ENOENT");
    };
    const hw = await collectLocalHardware(exec);
    assert.equal(hw.gpus.length, 0);
    assert.ok(hw.totalMemoryMiB > 0);
    assert.ok(hw.cpuCount >= 1);
  });

  it("discovers local Unsloth Studio (with or without auth), Ollama, and LM Studio", async () => {
    const probe: FleetHttpProbeFn = async (url) => {
      if (url === "http://127.0.0.1:8888/api/health") {
        return { status: 200, body: JSON.stringify({ status: "healthy", service: "Unsloth UI Backend" }) };
      }
      if (url === "http://127.0.0.1:8888/v1/models") {
        return { status: 401, body: "Unauthorized" };
      }
      if (url === "http://127.0.0.1:11434/api/tags") {
        return { status: 200, body: JSON.stringify({ models: [{ name: "qwen3:8b" }] }) };
      }
      if (url === "http://127.0.0.1:1234/v1/models") {
        return { status: 200, body: JSON.stringify({ data: [{ id: "gemma-3-27b" }] }) };
      }
      return null;
    };

    const servers = await discoverLocalModelServers({ probe });
    assert.equal(servers.length, 3);
    assert.deepEqual(
      servers.map((s) => [s.kind, s.requiresAuth ?? false, s.models]),
      [
        ["unsloth", true, []],
        ["ollama", false, ["qwen3:8b"]],
        ["lmstudio", false, ["gemma-3-27b"]],
      ],
    );
  });

  it("filters Tailscale peers to the same account, maps serve routes, and probes online desktop peers", async () => {
    const exec: FleetExecFn = async (file, args) => {
      if (file === "nvidia-smi") {
        return { stdout: "0, NVIDIA GeForce RTX 4090, 50, 24564, 1, 50, 28.0\n", stderr: "" };
      }
      if (args[0] === "status") {
        return {
          stdout: JSON.stringify({
            BackendState: "Running",
            CurrentTailnet: { Name: "owner@example.com", MagicDNSSuffix: "tail123.ts.net" },
            User: {
              "1001": { LoginName: "owner@example.com", DisplayName: "Owner" },
              "2002": { LoginName: "other@example.com", DisplayName: "Other User" },
            },
            Self: {
              ID: "self-id",
              UserID: 1001,
              HostName: "laptop",
              DNSName: "laptop.tail123.ts.net.",
              OS: "windows",
              TailscaleIPs: ["100.64.0.2"],
              Online: true,
            },
            Peer: {
              "peer-ws": {
                ID: "ws-id",
                UserID: 1001,
                HostName: "workstation",
                DNSName: "workstation.tail123.ts.net.",
                OS: "linux",
                TailscaleIPs: ["100.64.0.7"],
                Online: true,
              },
              "peer-phone": {
                ID: "phone-id",
                UserID: 1001,
                HostName: "galaxy-phone",
                DNSName: "galaxy-phone.tail123.ts.net.",
                OS: "android",
                TailscaleIPs: ["100.64.0.9"],
                Online: true,
              },
              "peer-offline": {
                ID: "old-id",
                UserID: 1001,
                HostName: "archive-box",
                DNSName: "archive-box.tail123.ts.net.",
                OS: "linux",
                TailscaleIPs: ["100.64.0.10"],
                Online: false,
                LastSeen: "2026-10-01T00:00:00Z",
              },
              "peer-other-user": {
                ID: "other-id",
                UserID: 2002,
                HostName: "shared-foreign",
                DNSName: "shared-foreign.tail123.ts.net.",
                OS: "linux",
                TailscaleIPs: ["100.64.0.50"],
                Online: true,
              },
            },
          }),
          stderr: "",
        };
      }
      if (args[0] === "serve") {
        return {
          stdout: JSON.stringify({
            Web: {
              "laptop.tail123.ts.net:8888": { Handlers: { "/": { Proxy: "http://127.0.0.1:8888" } } },
            },
          }),
          stderr: "",
        };
      }
      throw new Error(`Unexpected command ${file} ${args.join(" ")}`);
    };

    const probe: FleetHttpProbeFn = async (url) => {
      if (url === "http://127.0.0.1:8888/v1/models") {
        return { status: 200, body: JSON.stringify({ data: [{ id: "local-qwen" }] }) };
      }
      if (url === "https://workstation.tail123.ts.net:8888/api/health") {
        return { status: 200, body: JSON.stringify({ status: "healthy", service: "Unsloth UI Backend" }) };
      }
      if (url === "https://workstation.tail123.ts.net:8888/v1/models") {
        return { status: 200, body: JSON.stringify({ data: [{ id: "qwen4" }, { id: "cellgemma" }] }) };
      }
      if (url === "https://workstation.tail123.ts.net:8787/api/health") {
        return { status: 200, body: JSON.stringify({ ok: true, version: "0.36.0" }) };
      }
      if (url.includes("galaxy-phone")) {
        throw new Error("Should not probe mobile peers");
      }
      return null;
    };

    const snapshot = await discoverTailnetFleet({ localPort: 8787, exec, probe });
    assert.equal(snapshot.tailscaleConnected, true);
    assert.equal(snapshot.accountLogin, "owner@example.com");
    assert.equal(snapshot.machines.length, 4);
    assert.ok(!snapshot.machines.some((m) => m.id === "other-id"), "foreign Tailscale users must be excluded");

    const self = snapshot.machines[0]!;
    assert.equal(self.isSelf, true);
    assert.equal(self.studioUrl, "https://laptop.tail123.ts.net:8888");
    assert.equal(self.modelServers[0]?.baseUrl, "https://laptop.tail123.ts.net:8888/v1");
    assert.equal(self.hardware?.gpus[0]?.name, "NVIDIA GeForce RTX 4090");

    const ws = snapshot.machines.find((m) => m.id === "ws-id");
    assert.ok(ws);
    assert.equal(ws.ancillaUrl, "https://workstation.tail123.ts.net:8787");
    assert.equal(ws.studioUrl, "https://workstation.tail123.ts.net:8888");
    assert.deepEqual(ws.modelServers[0]?.models, ["qwen4", "cellgemma"]);

    // Online machines sort ahead of offline ones.
    assert.equal(snapshot.machines[3]?.id, "old-id");
    assert.equal(snapshot.machines[3]?.online, false);

    const providersSnap = await discoverProvidersSnapshot({ localPort: 8787, exec, probe });
    assert.equal(providersSnap.localServers[0]?.baseUrl, "http://127.0.0.1:8888/v1");
    assert.deepEqual(
      providersSnap.tailnetMachines.map((m) => m.hostname),
      ["workstation"],
    );
  });

  it("enforces authentication on GET /api/companion/fleet", async () => {
    const host = {
      auth: null,
      isServerAuthorized: false,
      fleet: async () => ({
        ok: true,
        tailscaleConnected: false,
        localHardware: { hostname: "x", platform: "linux", arch: "x64", cpuCount: 1, totalMemoryMiB: 1, freeMemoryMiB: 1, gpus: [] },
        machines: [],
        updatedAt: 1,
      }),
    } as unknown as CompanionRouteHost;

    const unauth = await handleCompanion(host, {
      method: "GET",
      path: "/api/companion/fleet",
      query: new URLSearchParams(),
      body: async () => ({}),
    });
    assert.equal(unauth?.status, 403);

    const devHost = { ...host, auth: { kind: "device" as const, deviceId: "dev-1" } };
    const authorized = await handleCompanion(devHost, {
      method: "GET",
      path: "/api/companion/fleet",
      query: new URLSearchParams(),
      body: async () => ({}),
    });
    assert.equal(authorized?.status, 200);
  });

  it("orders Unsloth aliases first and extracts context metadata without dropping raw repo models", () => {
    const raw = JSON.stringify({
      object: "list",
      data: [
        { id: "unsloth/Qwen4-35B-A3B-GGUF", quant: "UD-Q8_K_XL", display_name: "Qwen4-35B-A3B-GGUF" },
        { id: "google/cellgemma-e4b", display_name: "cellgemma-e4b" },
        { id: "qwen4", alias_for: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL", load_settings: { max_seq_length: 65536 } },
        { id: "qwen4-long", alias_for: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL", load_settings: { max_seq_length: 131072 } },
        { id: "cellgemma", alias_for: "google/cellgemma-e4b" },
      ],
    });
    const parsed = extractModelMetadataFromOpenAiPayload(raw);
    assert.deepEqual(parsed.models, [
      "qwen4",
      "qwen4-long",
      "cellgemma",
      "unsloth/Qwen4-35B-A3B-GGUF",
      "google/cellgemma-e4b",
    ]);
    assert.equal(parsed.modelDetails["qwen4"]?.contextLength, 65536);
    assert.equal(parsed.modelDetails["qwen4-long"]?.contextLength, 131072);
    assert.equal(parsed.modelDetails["unsloth/Qwen4-35B-A3B-GGUF"]?.displayName, "Qwen4-35B-A3B-GGUF");
  });

  it("discovers local media backend on port 8890 and preserves model capabilities and readiness metadata", async () => {
    const probe: FleetHttpProbeFn = async (url) => {
      if (url === "http://127.0.0.1:8890/v1/models") {
        return {
          status: 200,
          body: JSON.stringify({
            object: "list",
            data: [
              {
                id: "sensenova-u1.6",
                capabilities: ["image-generation", "image-editing"],
                ready: true,
              },
              {
                id: "flux-1-dev",
                capabilities: ["image-generation"],
                ready: false,
              },
            ],
          }),
        };
      }
      return null;
    };

    const servers = await discoverLocalModelServers({ probe });
    const media = servers.find((s) => s.kind === "media");
    assert.ok(media, "expected media server to be discovered on 8890");
    assert.equal(media.baseUrl, "http://127.0.0.1:8890/v1");
    assert.deepEqual(media.models, ["sensenova-u1.6", "flux-1-dev"]);
    assert.deepEqual(media.modelDetails?.["sensenova-u1.6"]?.capabilities, ["image-generation", "image-editing"]);
    assert.equal(media.modelDetails?.["sensenova-u1.6"]?.ready, true);
    assert.deepEqual(media.modelDetails?.["flux-1-dev"]?.capabilities, ["image-generation"]);
    assert.equal(media.modelDetails?.["flux-1-dev"]?.ready, false);
    assert.match(media.modelDetails?.["sensenova-u1.6"]?.description ?? "", /image-generation/);
  });

  it("exposes accurate profiles for all 7 local Unsloth models including cellgemma 16384 without overriding explicit fields or non-target models", () => {
    const raw = JSON.stringify({
      object: "list",
      data: [
        { id: "unsloth/Qwen4-35B-A3B-GGUF" },
        { id: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF" },
        { id: "google/cellgemma-e4b", display_name: "cellgemma-e4b" },
        { id: "qwen4", alias_for: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL" },
        { id: "qwen4-long", alias_for: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL" },
        { id: "qwen4-uncensored", alias_for: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF:Q4_K_M" },
        { id: "cellgemma", alias_for: "google/cellgemma-e4b" },
        { id: "gemma-3-27b" },
        { id: "qwen4-35b", context_length: 32768 },
      ],
    });
    const parsed = extractModelMetadataFromOpenAiPayload(raw);

    assert.equal(parsed.modelDetails["cellgemma"]?.contextLength, 16384);
    assert.equal(parsed.modelDetails["cellgemma"]?.supportsTools, false);
    assert.equal(parsed.modelDetails["cellgemma"]?.isConversational, false);
    assert.deepEqual(parsed.modelDetails["cellgemma"]?.supportedReasoningEfforts, []);
    assert.equal(parsed.modelDetails["cellgemma"]?.defaultReasoningEffort, null);
    assert.equal(parsed.modelDetails["cellgemma"]?.modelFamily, "cellgemma");
    assert.match(parsed.modelDetails["cellgemma"]?.description ?? "", /16K ctx/);

    assert.equal(parsed.modelDetails["google/cellgemma-e4b"]?.contextLength, 16384);
    assert.equal(parsed.modelDetails["google/cellgemma-e4b"]?.supportsTools, false);
    assert.equal(parsed.modelDetails["google/cellgemma-e4b"]?.isConversational, false);

    assert.equal(parsed.modelDetails["qwen4"]?.contextLength, 65536);
    assert.deepEqual(parsed.modelDetails["qwen4"]?.supportedReasoningEfforts, ["none", "low", "medium", "high", "xhigh"]);
    assert.equal(parsed.modelDetails["qwen4"]?.defaultReasoningEffort, null);
    assert.equal(parsed.modelDetails["qwen4"]?.supportsTools, true);
    assert.equal(parsed.modelDetails["qwen4"]?.isConversational, true);
    assert.equal(parsed.modelDetails["qwen4"]?.modelFamily, "qwen");

    assert.equal(parsed.modelDetails["unsloth/Qwen4-35B-A3B-GGUF"]?.contextLength, 65536);
    assert.equal(parsed.modelDetails["qwen4-long"]?.contextLength, 131072);

    assert.equal(parsed.modelDetails["qwen4-uncensored"]?.contextLength, 65536);
    assert.deepEqual(parsed.modelDetails["qwen4-uncensored"]?.supportedReasoningEfforts, ["low", "high", "xhigh"]);
    assert.equal(parsed.modelDetails["AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF"]?.contextLength, 65536);
    assert.deepEqual(parsed.modelDetails["AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF"]?.supportedReasoningEfforts, ["low", "high", "xhigh"]);

    // Non-target models must not be overwritten with cellgemma/qwen4 profiles.
    assert.equal(parsed.modelDetails["gemma-3-27b"], undefined);
    assert.equal(parsed.modelDetails["qwen4-35b"]?.contextLength, 32768);
    assert.equal(parsed.modelDetails["qwen4-35b"]?.modelFamily, undefined);

    // Explicit values on /v1/models must always win over inferred defaults.
    const explicit = extractModelMetadataFromOpenAiPayload(
      JSON.stringify({
        data: [
          {
            id: "cellgemma",
            context_length: 8192,
            supports_tools: true,
            is_conversational: true,
            supported_reasoning_efforts: ["low"],
            default_reasoning_effort: "low",
            model_family: "custom-gemma",
          },
        ],
      }),
    );
    assert.equal(explicit.modelDetails["cellgemma"]?.contextLength, 8192);
    assert.equal(explicit.modelDetails["cellgemma"]?.supportsTools, true);
    assert.equal(explicit.modelDetails["cellgemma"]?.isConversational, true);
    assert.deepEqual(explicit.modelDetails["cellgemma"]?.supportedReasoningEfforts, ["low"]);
    assert.equal(explicit.modelDetails["cellgemma"]?.defaultReasoningEffort, "low");
    assert.equal(explicit.modelDetails["cellgemma"]?.modelFamily, "custom-gemma");
  });
});
