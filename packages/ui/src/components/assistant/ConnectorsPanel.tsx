import { useEffect, useState } from "react";
import { useApp, useController, useNow } from "../../app/context.js";
import { errorMessage } from "../../client.js";
import type {
  AssistantCompanionAssistPlan,
  AssistantConnectorActivity,
  AssistantConnectorView,
  AssistantConnectorsView,
  AssistantDeviceOAuthStart,
  AssistantSshSetupView,
  AssistantTaskView,
  AssistantWriteCard,
  AssistantWriteClass,
} from "../../types.js";
import { Row, Section } from "../settings/layout.js";
import { Button, Toggle, cn } from "../ui/primitives.js";
import { ago, useAssistantCall, useAssistantData } from "./api.js";
import {
  activityLine,
  CONNECTOR_FILTER_TABS,
  connectorMatchesFilter,
  inferredCategory,
  mayChange,
  reachNote,
  statusOf,
  tokenLooksUsable,
  WRITE_CLASSES,
  type ConnectorFilterTab,
} from "./connectors.js";
import { Chip, Notice } from "./parts.js";
import { WriteCardView } from "./WriteCard.js";

const INPUT = "h-8 w-full min-w-0 rounded-lg border border-line bg-sunken px-2.5 text-sm text-fg outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-focus shadow-well";
const SELECT = "h-7 rounded-lg border border-line bg-sunken px-2 text-xs text-fg outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50 shadow-well";
const LINK = "text-accent-text underline-offset-2 hover:underline";

function ConnectorMark(props: { id: string; name: string }) {
  switch (props.id) {
    case "github":
      return (
        <span aria-hidden="true" className="inline-flex size-5 shrink-0 items-center justify-center rounded-md border border-line-strong/70 bg-sunken text-fg">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
            <path d="M8 0.5a7.5 7.5 0 0 0-2.37 14.62c.37.07.5-.16.5-.36v-1.3c-2.09.46-2.53-.9-2.53-.9-.34-.87-.84-1.1-.84-1.1-.68-.47.05-.46.05-.46.76.05 1.16.78 1.16.78.67 1.15 1.76.82 2.2.63.07-.49.26-.82.48-1.01-1.67-.19-3.42-.83-3.42-3.71 0-.82.29-1.49.77-2.02-.08-.19-.33-.96.07-2 0 0 .63-.2 2.06.77a7.15 7.15 0 0 1 3.76 0c1.43-.97 2.06-.77 2.06-.77.4 1.04.15 1.81.07 2 .48.53.77 1.2.77 2.02 0 2.89-1.76 3.52-3.43 3.7.27.24.51.7.51 1.42v2.1c0 .2.13.44.51.36A7.5 7.5 0 0 0 8 0.5Z" />
          </svg>
        </span>
      );
    case "gmail":
      return (
        <span aria-hidden="true" className="inline-flex size-5 shrink-0 items-center justify-center rounded-md border border-line bg-sunken text-[oklch(0.68_0.18_25)]">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <rect x="1.75" y="3" width="12.5" height="10" rx="1.75" />
            <path d="m2.25 4.25 5.75 4.5 5.75-4.5" />
          </svg>
        </span>
      );
    case "google_drive":
      return (
        <span aria-hidden="true" className="inline-flex size-5 shrink-0 items-center justify-center rounded-md border border-line bg-sunken text-[oklch(0.72_0.15_155)]">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
            <path d="M5.6 2.2h4.8l4.1 7.1-2.4 4.3H3.9L1.5 9.3 5.6 2.2Z" />
            <path d="M5.6 2.2 10.4 9.3H1.5" />
            <path d="m10.4 9.3-2.5 4.3" />
          </svg>
        </span>
      );
    case "google_colab":
      return (
        <span aria-hidden="true" className="inline-flex size-5 shrink-0 items-center justify-center rounded-md border border-line bg-sunken text-[oklch(0.76_0.16_65)]">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="5.2" cy="8" r="2.9" />
            <circle cx="10.8" cy="8" r="2.9" />
          </svg>
        </span>
      );
    case "youtube":
      return (
        <span aria-hidden="true" className="inline-flex size-5 shrink-0 items-center justify-center rounded-md border border-line bg-sunken text-[oklch(0.66_0.21_27)]">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
            <path d="M14.6 4.8a1.8 1.8 0 0 0-1.27-1.28C12.2 3.2 8 3.2 8 3.2s-4.2 0-5.33.32A1.8 1.8 0 0 0 1.4 4.8C1.1 5.93 1.1 8 1.1 8s0 2.07.3 3.2a1.8 1.8 0 0 0 1.27 1.28C3.8 12.8 8 12.8 8 12.8s4.2 0 5.33-.32a1.8 1.8 0 0 0 1.27-1.28c.3-1.13.3-3.2.3-3.2s0-2.07-.3-3.2ZM6.6 10.1V5.9L10.3 8l-3.7 2.1Z" />
          </svg>
        </span>
      );
    case "cloudflare":
      return (
        <span aria-hidden="true" className="inline-flex size-5 shrink-0 items-center justify-center rounded-md border border-line bg-sunken text-[oklch(0.74_0.17_52)]">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M4.2 11.8h7.5a2.6 2.6 0 0 0 .3-5.18A3.8 3.8 0 0 0 4.7 5.5a2.9 2.9 0 0 0-.5 5.76" />
          </svg>
        </span>
      );
    case "ssh":
      return (
        <span aria-hidden="true" className="inline-flex size-5 shrink-0 items-center justify-center rounded-md border border-line bg-sunken text-[oklch(0.74_0.14_195)]">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.75" />
            <path d="m4.5 6.25 2.25 1.75-2.25 1.75M8.25 10h3" />
          </svg>
        </span>
      );
    case "google_compute":
      return (
        <span aria-hidden="true" className="inline-flex size-5 shrink-0 items-center justify-center rounded-md border border-line bg-sunken text-[oklch(0.72_0.15_255)]">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <rect x="4" y="4" width="8" height="8" rx="1.25" />
            <rect x="6.5" y="6.5" width="3" height="3" fill="currentColor" stroke="none" />
            <path d="M6 1.75V4M10 1.75V4M6 12v2.25M10 12v2.25M1.75 6H4M1.75 10H4M12 6h2.25M12 10h2.25" />
          </svg>
        </span>
      );
    case "supabase":
      return (
        <span aria-hidden="true" className="inline-flex size-5 shrink-0 items-center justify-center rounded-md border border-line bg-sunken text-[oklch(0.75_0.17_158)]">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
            <path d="M9.1 1.4c.4-.5 1.2-.2 1.2.4v5.1h3.6c.6 0 .9.7.5 1.2l-5.5 6.5c-.4.5-1.2.2-1.2-.4V9.1H4.1c-.6 0-.9-.7-.5-1.2l5.5-6.5Z" />
          </svg>
        </span>
      );
    case "brevo":
      return (
        <span aria-hidden="true" className="inline-flex size-5 shrink-0 items-center justify-center rounded-md border border-line bg-sunken text-[oklch(0.72_0.14_175)]">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M4 2.5h4.5a2.75 2.75 0 0 1 0 5.5H4V2.5Z" />
            <path d="M4 8h5.25a2.75 2.75 0 0 1 0 5.5H4V8Z" />
          </svg>
        </span>
      );
    case "hostinger":
      return (
        <span aria-hidden="true" className="inline-flex size-5 shrink-0 items-center justify-center rounded-md border border-line bg-sunken text-[oklch(0.7_0.17_292)]">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3.5 2.5v11M12.5 2.5v11M3.5 8h9" />
          </svg>
        </span>
      );
    default:
      return (
        <span aria-hidden="true" className={cn("inline-flex size-5 shrink-0 items-center justify-center rounded-md border border-line bg-sunken text-[10px] font-semibold text-fg")}>
          {props.name.slice(0, 1).toUpperCase()}
        </span>
      );
  }
}

export type Busy =
  | "connect"
  | "auto-connect"
  | "assist"
  | "test"
  | "mode"
  | "policy"
  | "disconnect"
  | "ask"
  | "oauth-client"
  | "oauth-start"
  | "oauth-callback"
  | "oauth-device";

export interface CardState {
  token: string;
  goal: string;
  busy: Busy | null;
  error: string | null;
  note: string | null;
  oauthClientId?: string;
  oauthClientSecret?: string;
  oauthCallback?: string;
  oauthPendingUrl?: string | null;
  deviceFlow?: AssistantDeviceOAuthStart | null;
}

export interface CardHandlers {
  token(value: string): void;
  goal(value: string): void;
  connect(): void;
  autoConnect?(): void;
  assist?(): void;
  test(): void;
  mode(on: boolean): void;
  policy(kind: AssistantWriteClass, value: "off" | "ask" | "always"): void;
  disconnect(): void;
  ask(): void;
  oauthClientId?(value: string): void;
  oauthClientSecret?(value: string): void;
  oauthCallback?(value: string): void;
  saveOAuthClient?(): void;
  clearOAuthClient?(): void;
  startOAuth?(): void;
  completeOAuth?(): void;
  startDeviceOAuth?(): void;
}

/**
 * Accounts and remote machines the assistant can work in. Everything starts read-only, every change waits for explicit
 * user approval, and connecting prefers one-click browser authorization, local CLI sessions, or AI Companion setup.
 */
export function ConnectorsPanel(props: { changed: () => void; bump: number }) {
  const controller = useController();
  const hasProjects = useApp((s) => s.projects.length > 0);
  const call = useAssistantCall();
  const data = useAssistantData<AssistantConnectorsView>("/connectors", props.bump);
  const activity = useAssistantData<{ entries: AssistantConnectorActivity[] }>("/connectors/activity?limit=30", props.bump);
  const proposals = useAssistantData<{ proposals: AssistantWriteCard[] }>("/connectors/proposals", props.bump);
  const now = useNow(30_000);
  const [filter, setFilter] = useState<ConnectorFilterTab>("all");
  const [search, setSearch] = useState("");
  const [assistNotice, setAssistNotice] = useState<string | null>(null);

  const views = data.data?.connectors ?? [];
  const connectedCount = views.filter((v) => v.connected).length;
  const googleViews = views.filter((v) => inferredCategory(v) === "google");
  const filteredViews = views.filter((v) => connectorMatchesFilter(v, filter, search));
  const nameOf = (id: string): string => views.find((v) => v.id === id)?.name ?? id;

  const launchCompanionSetup = async (connectorId: string): Promise<string> => {
    const reply = await call<{ plan: AssistantCompanionAssistPlan; task?: AssistantTaskView }>(
      "POST",
      `/connectors/${encodeURIComponent(connectorId)}/assist`,
      { startTask: !hasProjects },
    );
    if (reply.plan.targetUrl && typeof window !== "undefined") {
      if (controller.browserSocketUrl() !== null) {
        controller.toggleBrowserPanel(true);
      } else {
        window.open(reply.plan.targetUrl, "_blank", "noopener,noreferrer");
      }
    }
    if (hasProjects) {
      controller.newThread();
      void controller.send(reply.plan.prompt);
      return `Opened a guided Companion setup chat for ${reply.plan.connectorName}.`;
    }
    if (reply.task) {
      const msg = `Companion started "${reply.plan.title}" under Tasks to handle the setup.`;
      setAssistNotice(msg);
      return msg;
    }
    if (reply.plan.targetUrl && typeof window !== "undefined") {
      window.open(reply.plan.targetUrl, "_blank", "noopener,noreferrer");
    }
    const fallback = `Opened ${reply.plan.connectorName} setup page. Add a workspace folder anytime if you want the coding Companion to run local CLI commands for you.`;
    setAssistNotice(fallback);
    return fallback;
  };

  return (
    <div>
      <div className="ancilla-surface-elevated mt-6 rounded-xl px-4 py-3.5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-fg">
              Connect services by opening an authorization link — or let your Companion handle the setup.
            </p>
            <p className="mt-1 text-xs text-muted">
              Every connection starts read-only. You choose which kinds of changes it may ask for, and every change shows its exact details for your OK before anything runs.
            </p>
          </div>
          <Chip tone={connectedCount > 0 ? "ok" : "plain"}>
            {connectedCount} of {views.length} connected
          </Chip>
        </div>
        <details className="mt-2 text-xs text-subtle">
          <summary className="cursor-pointer hover:text-fg">How credentials and privacy work</summary>
          <p className="mt-1.5 leading-relaxed text-muted">
            Tokens stay in {data.data?.storage ?? "an encrypted file on this computer"} and never enter prompts, logs, or API responses. What the assistant reads from an account is sent to the model answering your request, just like messages you type.
          </p>
        </details>
      </div>

      {assistNotice ? (
        <div className="mt-4">
          <Notice>{assistNotice}</Notice>
        </div>
      ) : null}

      {data.error && !data.data ? (
        <div className="mt-6">
          <Notice tone="error">{data.error}</Notice>
        </div>
      ) : null}

      <ProposalList cards={proposals.data?.proposals ?? []} changed={props.changed} />

      {views.length > 0 ? (
        <div className="mt-6 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Filter connectors">
            {CONNECTOR_FILTER_TABS.map((tab) => {
              const count = views.filter((v) => connectorMatchesFilter(v, tab.id, "")).length;
              const active = filter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setFilter(tab.id)}
                  className={cn(
                    "inline-flex h-7 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-[background-color,border-color,color,box-shadow,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97]",
                    active
                      ? "border-accent bg-accent/15 text-fg shadow-[var(--rim-top)]"
                      : "border-line bg-sunken text-muted hover:border-line-strong hover:text-fg",
                  )}
                >
                  <span>{tab.label}</span>
                  <span className="text-[11px] text-subtle">{count}</span>
                </button>
              );
            })}
          </div>
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.currentTarget.value)}
            placeholder="Filter connectors..."
            aria-label="Filter connectors by name"
            className="h-7 w-full rounded-lg border border-line bg-sunken px-2.5 text-xs text-fg outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-focus @min-[520px]:w-48 shadow-well"
          />
        </div>
      ) : null}

      {(filter === "all" || filter === "google") && !search.trim() && googleViews.some((v) => !v.connected) ? (
        <GoogleSuiteBanner
          views={googleViews}
          changed={props.changed}
          onAssist={() => void launchCompanionSetup("gmail")}
        />
      ) : null}

      {filteredViews.length === 0 && views.length > 0 ? (
        <div className="mt-6 rounded-xl border border-line bg-raised p-5 text-center text-xs text-muted">
          No connectors match that filter.
        </div>
      ) : null}

      {filteredViews.map((view) => (
        <ConnectorCard
          key={view.id}
          view={view}
          bump={props.bump}
          changed={props.changed}
          onAssist={launchCompanionSetup}
        />
      ))}

      <ActivityList entries={activity.data?.entries ?? []} now={now} nameOf={nameOf} />
    </div>
  );
}

/** Unified one-click Google Suite card so Gmail, Google Drive, Google Colab, and YouTube connect together with one sign-in. */
function GoogleSuiteBanner(props: { views: AssistantConnectorView[]; changed: () => void; onAssist: () => void }) {
  const call = useAssistantCall();
  const unconnectedIds = props.views.filter((v) => !v.connected).map((v) => v.id);
  const [selected, setSelected] = useState<string[]>(unconnectedIds);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [busy, setBusy] = useState<"save" | "start" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const clientReady = props.views.some((v) => v.oauth?.clientConfigured);
  const pending = props.views.some((v) => v.oauth?.pending);

  useEffect(() => {
    setSelected((prev) => {
      const stillValid = prev.filter((id) => unconnectedIds.includes(id));
      return stillValid.length > 0 ? stillValid : unconnectedIds;
    });
  }, [unconnectedIds.join(",")]);

  useEffect(() => {
    if (!pending || typeof window === "undefined") return;
    const refresh = (): void => props.changed();
    window.addEventListener("focus", refresh);
    const timer = window.setInterval(refresh, 2500);
    return () => {
      window.removeEventListener("focus", refresh);
      window.clearInterval(timer);
    };
  }, [pending, props]);

  const toggleService = (id: string): void => {
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const saveSharedClient = async (): Promise<void> => {
    setBusy("save");
    setError(null);
    setNote(null);
    try {
      await call("POST", "/connectors/oauth/google-client", {
        clientId: clientId.trim(),
        clientSecret: clientSecret.trim(),
      });
      setClientId("");
      setClientSecret("");
      setNote("Google sign-in is ready for Gmail, Drive, Colab, and YouTube. Click Authorize in browser below.");
      props.changed();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const startSuiteSignIn = async (): Promise<void> => {
    setBusy("start");
    setError(null);
    setNote(null);
    try {
      const started = await call<{ authorizeUrl: string; connectors: string[] }>("POST", "/connectors/oauth/google-suite", {
        connectors: selected,
      });
      if (typeof window !== "undefined") {
        window.open(started.authorizeUrl, "_blank", "noopener,noreferrer");
      }
      setNote("Opened Google sign-in in your browser — approve once there to connect all selected Google services.");
      props.changed();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Section title="Google Suite — One-Click Sign-In">
      <div className="px-4 py-3.5">
        <p className="text-xs text-muted">
          Authorize Gmail, Google Drive, Google Colab, and YouTube together in one Google browser consent screen instead of setting up each service one by one.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          {props.views.map((v) => {
            const checked = v.connected || selected.includes(v.id);
            return (
              <label
                key={v.id}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs",
                  v.connected
                    ? "border-ok/40 bg-ok/10 text-fg opacity-80"
                    : checked
                      ? "border-accent/60 bg-sunken text-fg"
                      : "border-line bg-sunken text-muted",
                )}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={v.connected || busy !== null}
                  onChange={() => toggleService(v.id)}
                  className="accent-accent"
                />
                <ConnectorMark id={v.id} name={v.name} />
                <span>{v.name}</span>
                {v.connected ? <span className="text-[11px] text-ok-text">Connected</span> : null}
              </label>
            );
          })}
        </div>

        <div className="mt-3.5 flex flex-wrap items-center gap-2.5">
          {clientReady ? (
            <Button
              size="sm"
              variant="accent"
              loading={busy === "start"}
              disabled={busy !== null || selected.length === 0}
              onClick={() => void startSuiteSignIn()}
            >
              Open Google link &amp; authorize ({selected.length})
            </Button>
          ) : (
            <Button size="sm" variant="accent" disabled={busy !== null} onClick={props.onAssist}>
              Let Companion set up Google sign-in
            </Button>
          )}
          <a
            className={`text-xs ${LINK}`}
            href="https://console.cloud.google.com/apis/credentials"
            target="_blank"
            rel="noreferrer"
          >
            Open Google Cloud Credentials ↗
          </a>
        </div>

        {!clientReady ? (
          <details className="mt-3 text-xs text-muted">
            <summary className="cursor-pointer font-medium text-fg">
              Have a Google Desktop OAuth Client ID? Paste once for all 4 services
            </summary>
            <form
              className="mt-2.5 flex max-w-md flex-col gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (clientId.trim().length >= 4 && !busy) void saveSharedClient();
              }}
            >
              <input
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder="Google Desktop OAuth Client ID (xxx.apps.googleusercontent.com)"
                value={clientId}
                onChange={(e) => setClientId(e.currentTarget.value)}
                className={INPUT}
              />
              <input
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder="Client Secret (if issued)"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.currentTarget.value)}
                className={INPUT}
              />
              <div>
                <Button type="submit" size="sm" variant="secondary" loading={busy === "save"} disabled={busy !== null || clientId.trim().length < 4}>
                  Save shared Google client
                </Button>
              </div>
            </form>
          </details>
        ) : null}

        {note ? <p className="mt-2.5 text-xs text-muted">{note}</p> : null}
        {error ? <div className="mt-2.5"><Notice tone="error">{error}</Notice></div> : null}
      </div>
    </Section>
  );
}

/** Multi-machine OpenSSH setup panel rendered inside the Remote Machines (SSH) connector card. */
function SshMachinesManager(props: { bump: number; changed: () => void; onAssist: () => void }) {
  const call = useAssistantCall();
  const setup = useAssistantData<AssistantSshSetupView>("/connectors/ssh/setup", props.bump);
  const [hostInput, setHostInput] = useState("");
  const [aliasInput, setAliasInput] = useState("");
  const [portInput, setPortInput] = useState("22");
  const [busy, setBusy] = useState<string | null>(null);
  const [keyCopyNote, setKeyCopyNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const info = setup.data;
  const hosts = info?.hosts ?? [];
  const discovered = info?.discovered ?? [];

  const addMachine = async (payload: Record<string, unknown>, busyKey: string): Promise<void> => {
    setBusy(busyKey);
    setError(null);
    try {
      await call("POST", "/connectors/ssh/hosts", payload);
      setHostInput("");
      setAliasInput("");
      setPortInput("22");
      props.changed();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const testMachine = async (id: string): Promise<void> => {
    setBusy(`test:${id}`);
    setError(null);
    try {
      await call("POST", `/connectors/ssh/hosts/${encodeURIComponent(id)}/test`, {});
      props.changed();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const removeMachine = async (id: string): Promise<void> => {
    setBusy(`del:${id}`);
    setError(null);
    try {
      await call("DELETE", `/connectors/ssh/hosts/${encodeURIComponent(id)}`);
      props.changed();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const generateKey = async (): Promise<void> => {
    setBusy("keygen");
    setError(null);
    setKeyCopyNote(null);
    try {
      const generated = await call<{ publicKey: string; copyHint: string }>("POST", "/connectors/ssh/keygen", {});
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(generated.publicKey).catch(() => undefined);
        setKeyCopyNote(`Generated Ed25519 key and copied public key to clipboard. Authorize with: ${generated.copyHint}`);
      } else {
        setKeyCopyNote(`Generated Ed25519 key. Authorize with: ${generated.copyHint}`);
      }
      props.changed();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="border-t border-line px-4 py-3.5">
      {discovered.length > 0 ? (
        <div className="mb-3.5">
          <p className="text-xs font-medium text-fg">Discovered in ~/.ssh/config — connect in one click</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {discovered.slice(0, 8).map((d) => (
              <Button
                key={d.alias}
                size="xs"
                variant="secondary"
                loading={busy === `disc:${d.alias}`}
                disabled={busy !== null}
                onClick={() =>
                  void addMachine(
                    {
                      alias: d.alias,
                      host: d.host,
                      port: d.port,
                      user: d.user,
                      identityFile: d.identityFile,
                      jumpHost: d.jumpHost,
                      source: "ssh_config",
                    },
                    `disc:${d.alias}`,
                  )
                }
              >
                + Connect {d.alias} ({d.user ? `${d.user}@` : ""}{d.host})
              </Button>
            ))}
          </div>
        </div>
      ) : null}

      {hosts.length > 0 ? (
        <div className="mb-3.5 space-y-2">
          <p className="text-xs font-medium text-fg">Configured remote machines ({hosts.length})</p>
          {hosts.map((h) => (
            <div key={h.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-sunken px-3 py-2 text-xs shadow-well">
              <div className="min-w-0">
                <span className="font-medium text-fg">{h.alias}</span>{" "}
                <span className="font-mono text-subtle">
                  ({h.user ? `${h.user}@` : ""}{h.host}:{h.port})
                </span>
                {h.lastMessage ? (
                  <span className={cn("ml-2", h.lastOk ? "text-ok-text" : "text-warn-text")}>
                    · {h.lastMessage}
                  </span>
                ) : null}
              </div>
              <div className="flex items-center gap-1.5">
                <Button size="xs" variant="secondary" loading={busy === `test:${h.id}`} disabled={busy !== null} onClick={() => void testMachine(h.id)}>
                  Check
                </Button>
                <Button size="xs" variant="ghost" loading={busy === `del:${h.id}`} disabled={busy !== null} onClick={() => void removeMachine(h.id)}>
                  Remove
                </Button>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (hostInput.trim().length >= 3 && !busy) {
            void addMachine(
              {
                host: hostInput.trim(),
                ...(aliasInput.trim() ? { alias: aliasInput.trim() } : {}),
                ...(portInput.trim() ? { port: Number(portInput.trim()) || 22 } : {}),
              },
              "add",
            );
          }
        }}
      >
        <input
          type="text"
          value={hostInput}
          onChange={(e) => setHostInput(e.currentTarget.value)}
          placeholder="ubuntu@203.0.113.10 or dev-box.local"
          aria-label="SSH user@hostname"
          className={`${INPUT} min-w-[160px] flex-1`}
        />
        <input
          type="text"
          value={aliasInput}
          onChange={(e) => setAliasInput(e.currentTarget.value)}
          placeholder="Nickname (optional)"
          aria-label="SSH machine nickname"
          className={`${INPUT} w-32 sm:w-36`}
        />
        <input
          type="number"
          min={1}
          max={65535}
          value={portInput}
          onChange={(e) => setPortInput(e.currentTarget.value)}
          aria-label="SSH port"
          className={`${INPUT} w-20`}
        />
        <Button type="submit" size="sm" variant="accent" loading={busy === "add"} disabled={busy !== null || hostInput.trim().length < 3}>
          Add SSH machine
        </Button>
      </form>

      <div className="mt-3 flex flex-wrap items-center gap-3 text-xs">
        <Button size="xs" variant="secondary" loading={busy === "keygen"} disabled={busy !== null} onClick={() => void generateKey()}>
          {info?.publicKey ? "Copy Ancilla SSH public key" : "Generate SSH keypair"}
        </Button>
        <Button size="xs" variant="ghost" disabled={busy !== null} onClick={props.onAssist}>
          Ask Companion to pair a server
        </Button>
        {info && !info.sshAvailable ? (
          <span className="text-warn-text">OpenSSH client (`ssh`) was not detected on PATH.</span>
        ) : null}
      </div>

      {info?.publicKey ? (
        <details className="mt-2 text-xs text-muted">
          <summary className="cursor-pointer hover:text-fg">Show public key ({info.keyPath}.pub)</summary>
          <pre className="mt-1.5 overflow-x-auto rounded-lg border border-line bg-sunken p-2 font-mono text-[11px] text-fg shadow-well">
            {info.publicKey}
          </pre>
        </details>
      ) : null}
      {keyCopyNote ? <p className="mt-2 text-xs text-muted">{keyCopyNote}</p> : null}
      {error ? <div className="mt-2"><Notice tone="error">{error}</Notice></div> : null}
    </div>
  );
}

/** Changes that no one was there to look at (a task nobody started in person): they wait here, and run only when this very card is approved. */
export function ProposalList(props: { cards: AssistantWriteCard[]; changed: () => void }) {
  const call = useAssistantCall();
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<string | null>(null);
  if (props.cards.length === 0 && !outcome && !error) return null;
  const answer = async (card: AssistantWriteCard, choice: string): Promise<void> => {
    setError(null);
    try {
      const reply = await call<{ done: boolean; text: string }>("POST", `/connectors/proposals/${encodeURIComponent(card.id)}`, { answer: choice });
      setOutcome(reply.done ? `Done: ${reply.text}` : reply.text);
    } catch (e) {
      setError(errorMessage(e));
    }
    props.changed();
  };
  return (
    <Section title="Waiting for you">
      {props.cards.map((card) => (
        <div key={card.id} className="border-t border-line px-4 py-3 first:border-t-0">
          <WriteCardView card={card} onAnswer={(choice) => void answer(card, choice)} />
        </div>
      ))}
      {outcome ? <p className="border-t border-line px-4 py-3 text-xs text-muted [overflow-wrap:anywhere]">{outcome}</p> : null}
      {error ? (
        <div className="border-t border-line px-4 py-3">
          <Notice tone="error">{error}</Notice>
        </div>
      ) : null}
    </Section>
  );
}

/** One account: its state held here, what it looks like in `ConnectorCardView`. */
function ConnectorCard(props: {
  view: AssistantConnectorView;
  bump: number;
  changed: () => void;
  onAssist: (connectorId: string) => Promise<string>;
}) {
  const call = useAssistantCall();
  const { view } = props;
  const [state, setState] = useState<CardState>({
    token: "",
    goal: "",
    busy: null,
    error: null,
    note: null,
    oauthClientId: "",
    oauthClientSecret: "",
    oauthCallback: "",
    oauthPendingUrl: null,
    deviceFlow: null,
  });
  const patch = (next: Partial<CardState>): void => setState((s) => ({ ...s, ...next }));
  const oauthWaiting = !view.connected && Boolean(view.oauth?.pending || state.oauthPendingUrl);
  useEffect(() => {
    if (!oauthWaiting || typeof window === "undefined") return;
    const refresh = (): void => props.changed();
    window.addEventListener("focus", refresh);
    const timer = window.setInterval(refresh, 2500);
    return () => {
      window.removeEventListener("focus", refresh);
      window.clearInterval(timer);
    };
  }, [oauthWaiting, props]);

  // Background poll for RFC 8628 OAuth Device Flow (e.g. GitHub Device Code)
  useEffect(() => {
    const flow = state.deviceFlow;
    if (!flow || view.connected || typeof window === "undefined") return;
    const intervalMs = Math.max(3000, (flow.intervalSeconds || 5) * 1000);
    const timer = window.setInterval(() => {
      void call<{ status: "pending" | "complete" }>("POST", `/connectors/${view.id}/oauth/device/poll`, {})
        .then((res) => {
          if (res.status === "complete") {
            patch({ deviceFlow: null, note: `Connected to ${view.name}.` });
            props.changed();
          }
        })
        .catch(() => undefined);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [state.deviceFlow, view.connected, view.id, view.name, call, props]);

  const run = async (busy: Busy, work: () => Promise<Partial<CardState> | void>): Promise<void> => {
    patch({ busy, error: null, note: null });
    try {
      patch({ ...((await work()) ?? {}), busy: null });
    } catch (error) {
      patch({ busy: null, error: errorMessage(error) });
    }
    props.changed();
  };
  const on: CardHandlers = {
    token: (token) => patch({ token }),
    goal: (goal) => patch({ goal }),
    oauthClientId: (oauthClientId) => patch({ oauthClientId }),
    oauthClientSecret: (oauthClientSecret) => patch({ oauthClientSecret }),
    oauthCallback: (oauthCallback) => patch({ oauthCallback }),
    connect: () =>
      void run("connect", async () => {
        await call("POST", `/connectors/${view.id}/connect`, { token: state.token.trim() });
        return { token: "", oauthPendingUrl: null, deviceFlow: null };
      }),
    autoConnect: () =>
      void run("auto-connect", async () => {
        await call("POST", `/connectors/${view.id}/auto-connect`, {});
        return { token: "", oauthPendingUrl: null, deviceFlow: null, note: `Connected ${view.name} automatically.` };
      }),
    assist: () =>
      void run("assist", async () => {
        const msg = await props.onAssist(view.id);
        return { note: msg };
      }),
    saveOAuthClient: () =>
      void run("oauth-client", async () => {
        await call("POST", `/connectors/${view.id}/oauth/client`, {
          clientId: (state.oauthClientId ?? "").trim(),
          clientSecret: (state.oauthClientSecret ?? "").trim(),
        });
        return {
          oauthClientId: "",
          oauthClientSecret: "",
          note: view.oauthGroup === "google"
            ? "Saved Google OAuth client for Gmail, Drive, Colab, and YouTube. Click Open link & authorize."
            : "Saved OAuth client. Click Open link & authorize.",
        };
      }),
    clearOAuthClient: () =>
      void run("oauth-client", async () => {
        await call("POST", `/connectors/${view.id}/oauth/client`, { clear: true });
        return { oauthPendingUrl: null, deviceFlow: null };
      }),
    startOAuth: () =>
      void run("oauth-start", async () => {
        const started = await call<{ authorizeUrl: string }>("POST", `/connectors/${view.id}/oauth/start`, {});
        if (typeof window !== "undefined") {
          window.open(started.authorizeUrl, "_blank", "noopener,noreferrer");
        }
        return {
          oauthPendingUrl: started.authorizeUrl,
          note: "Opened authorization link in your browser. Approve there and Ancilla will connect automatically.",
        };
      }),
    startDeviceOAuth: () =>
      void run("oauth-device", async () => {
        const started = await call<AssistantDeviceOAuthStart>("POST", `/connectors/${view.id}/oauth/device/start`, {});
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(started.userCode).catch(() => undefined);
        }
        if (typeof window !== "undefined") {
          window.open(started.verificationUriComplete ?? started.verificationUri, "_blank", "noopener,noreferrer");
        }
        return {
          deviceFlow: started,
          note: `Enter code ${started.userCode} (copied to clipboard) in the browser tab that just opened.`,
        };
      }),
    completeOAuth: () =>
      void run("oauth-callback", async () => {
        const raw = (state.oauthCallback ?? "").trim();
        await call("POST", `/connectors/${view.id}/oauth/callback`, raw.includes("://") ? { callbackUrl: raw } : { code: raw });
        return { oauthCallback: "", oauthPendingUrl: null, note: null };
      }),
    test: () => void run("test", async () => void (await call("POST", `/connectors/${view.id}/test`))),
    mode: (enabled) => void run("mode", async () => void (await call("PATCH", `/connectors/${view.id}`, { mode: enabled ? "read" : "off" }))),
    policy: (kind, value) => void run("policy", async () => void (await call("PATCH", `/connectors/${view.id}`, { policy: { [kind]: value } }))),
    disconnect: () =>
      void run("disconnect", async () => {
        const reply = await call<{ revoked?: boolean }>("DELETE", `/connectors/${view.id}`);
        return {
          oauthPendingUrl: null,
          deviceFlow: null,
          note: reply.revoked
            ? "Removed from Ancilla, and access was revoked with the provider."
            : `Removed from Ancilla. ${view.revoke.text}`,
        };
      }),
    ask: () =>
      void run("ask", async () => {
        await call("POST", "/connectors/ask", { connector: view.id, goal: state.goal.trim() });
        return { goal: "", note: "Started. It is under Tasks, and you are told when it is done." };
      }),
  };

  return (
    <ConnectorCardView
      view={view}
      state={state}
      on={on}
      extra={
        view.id === "ssh" ? (
          <SshMachinesManager bump={props.bump} changed={props.changed} onAssist={() => on.assist?.()} />
        ) : undefined
      }
    />
  );
}

export function ConnectorCardView(props: {
  view: AssistantConnectorView;
  state: CardState;
  on: CardHandlers;
  extra?: React.ReactNode;
}) {
  const { view, state, on, extra } = props;
  const status = statusOf(view);
  const busy = state.busy !== null;
  const reach = reachNote(view);
  const hasQuickCli = Boolean(view.quickAuth?.available && view.quickAuth.source !== "google_shared");
  const hasPrimaryEasyFlow = Boolean(view.oauth || hasQuickCli || view.id === "ssh");

  const tokenForm = (
    <form
      className="flex w-full min-w-0 flex-col gap-2 @min-[520px]:w-80"
      onSubmit={(event) => {
        event.preventDefault();
        if (tokenLooksUsable(state.token) && !busy) on.connect();
      }}
    >
      <input
        type="password"
        autoComplete="off"
        spellCheck={false}
        aria-label={`${view.name}: ${view.token.label}`}
        placeholder={view.token.label}
        value={state.token}
        onChange={(event) => on.token(event.currentTarget.value)}
        className={INPUT}
      />
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" size="sm" variant="accent" loading={state.busy === "connect"} disabled={busy || !tokenLooksUsable(state.token)}>
          Connect
        </Button>
        <a className={`text-xs ${LINK}`} href={view.token.helpUrl} target="_blank" rel="noreferrer">
          Make a token
        </a>
      </div>
    </form>
  );

  return (
    <Section
      title={
        <>
          <ConnectorMark id={view.id} name={view.name} />
          <span>{view.name}</span>
        </>
      }
    >
      <Row
        label={
          <span className="flex flex-wrap items-center gap-2">
            <Chip tone={status.tone}>{status.label}</Chip>
            <span>{view.summary}</span>
          </span>
        }
      >
        {view.connected ? (
          <div className="flex flex-wrap items-center gap-2">
            <Toggle checked={view.mode === "read"} label={`Let the assistant use ${view.name}`} disabled={busy} onChange={on.mode} />
            <Button size="sm" variant="secondary" loading={state.busy === "test"} disabled={busy} onClick={on.test}>
              Test
            </Button>
            <Button size="sm" variant="ghost" loading={state.busy === "disconnect"} disabled={busy} onClick={on.disconnect}>
              Disconnect
            </Button>
          </div>
        ) : on.assist ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="secondary" loading={state.busy === "assist"} disabled={busy} onClick={() => on.assist?.()}>
              Let Companion set up
            </Button>
          </div>
        ) : null}
      </Row>

      {!view.connected && hasQuickCli && view.quickAuth ? (
        <Row label="Detected on this computer" description={view.quickAuth.detail}>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="accent"
              loading={state.busy === "auto-connect"}
              disabled={busy}
              onClick={() => on.autoConnect?.()}
            >
              {view.quickAuth.label}
            </Button>
          </div>
        </Row>
      ) : null}

      {!view.connected && view.oauth ? (
        <Row
          label={view.oauth.clientConfigured ? "Authorize in browser" : "Browser sign-in"}
          description={
            view.oauth.clientConfigured
              ? "Click once to open the official authorization page in your browser — tokens refresh automatically."
              : view.oauth.recipe
          }
        >
          {view.oauth.clientConfigured ? (
            <div className="flex w-full min-w-0 flex-col gap-2 @min-[520px]:w-80">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="accent"
                  loading={state.busy === "oauth-start"}
                  disabled={busy}
                  onClick={() => on.startOAuth?.()}
                >
                  Open link &amp; authorize
                </Button>
                {view.oauth.supportsDeviceFlow && on.startDeviceOAuth ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={state.busy === "oauth-device"}
                    disabled={busy}
                    onClick={() => on.startDeviceOAuth?.()}
                  >
                    Use device code
                  </Button>
                ) : null}
                {!view.oauth.clientFromEnv ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    loading={state.busy === "oauth-client"}
                    disabled={busy}
                    onClick={() => on.clearOAuthClient?.()}
                  >
                    Change client
                  </Button>
                ) : null}
              </div>
              {state.deviceFlow ? (
                <div className="rounded-lg border border-line bg-sunken px-3 py-2 text-xs text-fg shadow-well">
                  One-time code: <span className="font-mono font-semibold">{state.deviceFlow.userCode}</span>{" "}
                  <a className={LINK} href={state.deviceFlow.verificationUri} target="_blank" rel="noreferrer">
                    Open verification page ↗
                  </a>
                </div>
              ) : null}
              {view.oauth.pending || state.oauthPendingUrl ? (
                <form
                  className="flex flex-wrap items-center gap-2 pt-1"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if ((state.oauthCallback ?? "").trim() !== "" && !busy) on.completeOAuth?.();
                  }}
                >
                  <input
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    aria-label={`${view.name}: Paste callback URL`}
                    placeholder="Paste redirect URL if on another device"
                    value={state.oauthCallback ?? ""}
                    onChange={(event) => on.oauthCallback?.(event.currentTarget.value)}
                    className={`${INPUT} flex-1`}
                  />
                  <Button
                    type="submit"
                    size="sm"
                    variant="secondary"
                    loading={state.busy === "oauth-callback"}
                    disabled={busy || (state.oauthCallback ?? "").trim() === ""}
                  >
                    Finish
                  </Button>
                </form>
              ) : null}
            </div>
          ) : (
            <div className="flex w-full min-w-0 flex-col gap-2 @min-[520px]:w-80">
              <div className="flex flex-wrap items-center gap-2.5">
                {on.assist ? (
                  <Button size="sm" variant="accent" loading={state.busy === "assist"} disabled={busy} onClick={() => on.assist?.()}>
                    Ask Companion to configure
                  </Button>
                ) : null}
                <a className={`text-xs ${LINK}`} href={view.oauth.helpUrl} target="_blank" rel="noreferrer">
                  Create OAuth client ↗
                </a>
              </div>
              <details className="text-xs text-muted">
                <summary className="cursor-pointer font-medium text-fg">Enter OAuth Client ID manually</summary>
                <form
                  className="mt-2 flex flex-col gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if ((state.oauthClientId ?? "").trim().length >= 4 && !busy) on.saveOAuthClient?.();
                  }}
                >
                  <input
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    aria-label={`${view.name}: OAuth Client ID`}
                    placeholder="OAuth Client ID"
                    value={state.oauthClientId ?? ""}
                    onChange={(event) => on.oauthClientId?.(event.currentTarget.value)}
                    className={INPUT}
                  />
                  <input
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    aria-label={`${view.name}: OAuth Client Secret (optional for PKCE)`}
                    placeholder="Client Secret (if issued)"
                    value={state.oauthClientSecret ?? ""}
                    onChange={(event) => on.oauthClientSecret?.(event.currentTarget.value)}
                    className={INPUT}
                  />
                  <div>
                    <Button
                      type="submit"
                      size="sm"
                      variant="secondary"
                      loading={state.busy === "oauth-client"}
                      disabled={busy || (state.oauthClientId ?? "").trim().length < 4}
                    >
                      Save OAuth client
                    </Button>
                  </div>
                </form>
              </details>
            </div>
          )}
        </Row>
      ) : null}

      {extra}

      {!view.connected ? (
        hasPrimaryEasyFlow ? (
          <div className="border-t border-line px-4 py-2.5">
            <details className="text-xs text-muted">
              <summary className="cursor-pointer font-medium text-fg">Advanced: connect with a manual token</summary>
              <p className="mt-1.5 mb-2.5 leading-relaxed">{view.token.recipe}</p>
              {tokenForm}
            </details>
          </div>
        ) : (
          <Row label="Open link & connect" description={view.token.recipe}>
            {tokenForm}
          </Row>
        )
      ) : null}

      {!view.connected && view.caution ? (
        <div className="border-t border-line px-4 py-3">
          <Notice>{view.caution}</Notice>
        </div>
      ) : null}

      {view.connected ? (
        <Row label="What it can read" description={reach ?? view.test?.message ?? "Press Test to see what the assistant is given."}>
          {view.test && view.test.offered.length > 0 ? (
            <details className="w-full min-w-0 text-xs text-muted @min-[520px]:w-80">
              <summary className="cursor-pointer font-medium text-fg">
                {view.test.offered.length} tools, {view.test.offered.some((t) => t.class !== "read") ? `${view.test.offered.filter((t) => t.class !== "read").length} of them ask first` : "read only"}
              </summary>
              <ul className="mt-2 space-y-1.5 border-l-2 border-line pl-3">
                {view.test.offered.map((tool) => (
                  <li key={tool.name}>
                    <span className="font-mono text-fg">{tool.name}</span>: {tool.text}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </Row>
      ) : null}
      {view.connected && view.test && !view.test.ok ? (
        <div className="border-t border-line px-4 py-3">
          <Notice tone="error">{view.test.message}</Notice>
        </div>
      ) : null}

      {view.connected && view.writeTools.length > 0 ? (
        <Row label="Changes it may ask for" description="Each starts off. Switch a kind on and the assistant may ask for it: you are shown the change, with every detail, and nothing is done until you say so. It needs a token that is allowed to make it.">
          <div className="flex w-full min-w-0 flex-col gap-2 @min-[520px]:w-80">
            {WRITE_CLASSES.filter((kind) => view.writeTools.some((tool) => tool.class === kind.id)).map((kind) => (
              <label key={kind.id} className="flex items-center justify-between gap-2 text-xs text-fg">
                <span className="min-w-0">
                  {kind.label}
                  <span className="block text-subtle">{view.writeTools.filter((tool) => tool.class === kind.id).map((tool) => tool.name).join(", ")}</span>
                </span>
                <select aria-label={`${view.name}: ${kind.label}`} value={view.policy[kind.id]} disabled={busy} onChange={(event) => on.policy(kind.id, event.currentTarget.value as "off" | "ask" | "always")} className={SELECT}>
                  <option value="off">Off</option>
                  <option value="ask">Ask me each time</option>
                  {view.policy[kind.id] === "always" ? <option value="always">Always</option> : null}
                </select>
              </label>
            ))}
            <details className="text-xs text-muted">
              <summary className="cursor-pointer font-medium text-fg">What each can do</summary>
              <ul className="mt-2 space-y-1.5 border-l-2 border-line pl-3">
                {view.writeTools.map((tool) => (
                  <li key={tool.name}>
                    <span className="font-mono text-fg">{tool.name}</span>: {tool.text}
                  </li>
                ))}
              </ul>
            </details>
          </div>
        </Row>
      ) : null}

      {view.connected && view.mode === "read" ? (
        <Row label={`Ask ${view.name}`} description={mayChange(view.policy) ? "It works in a task under Tasks. If you ask for a change, you are shown it first." : "It looks, and answers in a task under Tasks. It cannot change anything."}>
          <form
            className="flex w-full min-w-0 flex-wrap items-center gap-2 @min-[520px]:w-80"
            onSubmit={(event) => {
              event.preventDefault();
              if (state.goal.trim().length >= 3 && !busy) on.ask();
            }}
          >
            <input type="text" aria-label={`Ask ${view.name}`} placeholder="What is open on my account?" maxLength={1500} value={state.goal} onChange={(event) => on.goal(event.currentTarget.value)} className={`${INPUT} flex-1`} />
            <Button type="submit" size="sm" variant="secondary" loading={state.busy === "ask"} disabled={busy || state.goal.trim().length < 3}>
              Ask
            </Button>
          </form>
        </Row>
      ) : null}

      {state.error ? (
        <div className="border-t border-line px-4 py-3">
          <Notice tone="error">{state.error}</Notice>
        </div>
      ) : null}
      {state.note ? (
        <div className="border-t border-line px-4 py-3">
          <Notice>
            {state.note}{" "}
            {!view.connected ? (
              <a className={LINK} href={view.revoke.url} target="_blank" rel="noreferrer">
                Open that page
              </a>
            ) : null}
          </Notice>
        </div>
      ) : null}
    </Section>
  );
}

/** What the connectors did lately, newest first: when, which account, and what, in words. */
export function ActivityList(props: { entries: AssistantConnectorActivity[]; now: number; nameOf: (id: string) => string }) {
  return (
    <Section title="Activity">
      {props.entries.length === 0 ? (
        <p className="px-4 py-3 text-xs text-muted">Nothing yet. Every connection, check and read is written here, with the account, the tool and the task.</p>
      ) : (
        <ul>
          {props.entries.map((entry, index) => (
            <li key={`${entry.at}-${index}`} className="flex items-baseline justify-between gap-3 border-t border-line px-4 py-2 text-xs transition-colors duration-150 first:border-t-0 hover:bg-hover/40">
              <span className={cn("min-w-0 [overflow-wrap:anywhere]", entry.ok ? "text-fg" : "text-warn-text")}>{activityLine(entry, props.nameOf)}</span>
              <span className="shrink-0 text-subtle">{ago(entry.at, props.now)}</span>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
