import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectorCardView, type CardHandlers, type CardState } from "../src/components/assistant/ConnectorsPanel.js";
import { CONNECTOR_FILTER_TABS, connectorMatchesFilter, inferredCategory } from "../src/components/assistant/connectors.js";
import type { AssistantConnectorView } from "../src/types.js";

const OFF = { reversible: "off", communicates: "off", destructive: "off" } as const;

const makeView = (over: Partial<AssistantConnectorView> = {}): AssistantConnectorView => ({
  id: "cloudflare",
  name: "Cloudflare",
  category: "code_cloud",
  summary: "Your DNS zones, Workers, Pages projects, KV, D1 databases and Tunnels.",
  connected: false,
  mode: "off",
  connectedAt: null,
  token: {
    label: "Cloudflare API token",
    helpUrl: "https://dash.cloudflare.com/profile/api-tokens",
    recipe: "Create a Custom Token with Read permissions.",
  },
  revoke: {
    url: "https://dash.cloudflare.com/profile/api-tokens",
    text: "Delete the token in Cloudflare Dashboard.",
  },
  caution: null,
  policy: { ...OFF },
  writeTools: [],
  test: null,
  ...over,
});

const makeState = (over: Partial<CardState> = {}): CardState => ({
  token: "",
  goal: "",
  busy: null,
  error: null,
  note: null,
  ...over,
});

const baseHandlers: CardHandlers = {
  token: () => undefined,
  goal: () => undefined,
  connect: () => undefined,
  autoConnect: () => undefined,
  assist: () => undefined,
  test: () => undefined,
  mode: () => undefined,
  policy: () => undefined,
  disconnect: () => undefined,
  ask: () => undefined,
  startOAuth: () => undefined,
  startDeviceOAuth: () => undefined,
};

describe("Refactored Connectors UX: category filters, one-click CLI/link auth, and Companion intermediation", () => {
  it("categorizes and filters Google Colab, YouTube, Cloudflare, and Remote SSH accurately", () => {
    const colab = makeView({ id: "google_colab", name: "Google Colab", category: "google", oauthGroup: "google" });
    const yt = makeView({ id: "youtube", name: "YouTube", category: "google", oauthGroup: "google", connected: true });
    const cf = makeView({ id: "cloudflare", name: "Cloudflare", category: "code_cloud" });
    const ssh = makeView({
      id: "ssh",
      name: "Remote Machines (SSH)",
      category: "infrastructure",
      summary: "Your Linux, macOS, WSL and cloud servers over OpenSSH key authentication.",
    });
    const gce = makeView({
      id: "google_compute",
      name: "Google Compute Engine",
      category: undefined,
      summary: "Your Google Cloud VM instances, persistent disks, machine types and snapshots via Google Compute Engine MCP.",
    });

    assert.equal(inferredCategory(colab), "google");
    assert.equal(inferredCategory(ssh), "infrastructure");
    assert.equal(inferredCategory(gce), "infrastructure");
    assert.equal(connectorMatchesFilter(colab, "google", ""), true);
    assert.equal(connectorMatchesFilter(cf, "google", ""), false);
    assert.equal(connectorMatchesFilter(yt, "connected", ""), true);
    assert.equal(connectorMatchesFilter(colab, "connected", ""), false);
    assert.equal(connectorMatchesFilter(ssh, "infrastructure", "remote"), true);
    assert.equal(connectorMatchesFilter(gce, "infrastructure", "compute"), true);
    assert.equal(connectorMatchesFilter(ssh, "all", "workers"), false);
    const infraTab = CONNECTOR_FILTER_TABS.find((t) => t.id === "infrastructure");
    assert.ok(infraTab);
    assert.equal(infraTab.label, "Infrastructure");
  });

  it("surfaces one-click CLI auto-connect, browser link authorization, Device Flow, and Companion setup buttons", () => {
    // 1. Local Wrangler CLI detected on Cloudflare card -> 1-click primary button + manual token tucked in <details>
    const cfWithWrangler = renderToStaticMarkup(
      createElement(ConnectorCardView, {
        view: makeView({
          quickAuth: {
            available: true,
            source: "wrangler_cli",
            label: "Connect from Wrangler CLI",
            detail: "Wrangler is already signed into Cloudflare on this computer.",
          },
        }),
        state: makeState(),
        on: baseHandlers,
      }),
    );
    assert.match(cfWithWrangler, />Connect from Wrangler CLI</);
    assert.match(cfWithWrangler, />Let Companion set up</);
    assert.match(cfWithWrangler, /<summary[^>]*>Advanced: connect with a manual token<\/summary>/);

    // 2. Configured GitHub OAuth -> 1-click Open link & authorize + Use device code
    const ghOAuthReady = renderToStaticMarkup(
      createElement(ConnectorCardView, {
        view: makeView({
          id: "github",
          name: "GitHub",
          oauth: {
            scopes: ["read:user", "repo"],
            helpUrl: "https://github.com/settings/developers",
            recipe: "Authorize in browser.",
            clientConfigured: true,
            clientFromEnv: false,
            pending: false,
            canRevoke: false,
            supportsDeviceFlow: true,
          },
        }),
        state: makeState({
          deviceFlow: {
            deviceCode: "dc_1",
            userCode: "ABCD-9876",
            verificationUri: "https://github.com/login/device",
            intervalSeconds: 5,
            expiresAt: 999_999,
          },
        }),
        on: baseHandlers,
      }),
    );
    assert.match(ghOAuthReady, />Open link &amp; authorize</);
    assert.match(ghOAuthReady, />Use device code</);
    assert.match(ghOAuthReady, /ABCD-9876/);

    // 3. New brand marks render cleanly for google_colab, youtube, cloudflare, and ssh
    for (const [id, name] of [
      ["google_colab", "Google Colab"],
      ["youtube", "YouTube"],
      ["cloudflare", "Cloudflare"],
      ["ssh", "Remote Machines (SSH)"],
      ["google_compute", "Google Compute Engine"],
    ] as const) {
      const html = renderToStaticMarkup(
        createElement(ConnectorCardView, {
          view: makeView({ id, name }),
          state: makeState(),
          on: baseHandlers,
        }),
      );
      assert.match(html, new RegExp(name.replace(/[()]/g, "\\$&")));
      assert.match(html, /<svg /);
    }
  });
});
