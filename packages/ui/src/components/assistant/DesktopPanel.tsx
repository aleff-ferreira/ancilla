import { useCallback, useState } from "react";
import { errorMessage } from "../../client.js";
import { desktopRequests, digestLine, isEdited, keepRunningControls, networkChoices, standaloneLine, startingPick, switchesReads, type DesktopRequest } from "../../model/desktop.js";
import type { DesktopDigestView, DesktopFindingView, DesktopOrderView, DesktopProfilesView, DesktopSettingsReply, DesktopSettingsView, DesktopStandaloneView, DesktopStatusView } from "../../types.js";
import { Row, Section } from "../settings/SettingsPage.js";
import { Modal } from "../ui/overlays.js";
import { Button, Spinner, Toggle } from "../ui/primitives.js";
import { ago, useAssistantCall, useAssistantData } from "./api.js";
import { OrderCardView, type OrderBusy } from "./OrderCard.js";
import { Chip, Notice } from "./parts.js";

/**
 * The Desktop tab: the three switches (all off until the person switches them on), the Wi-Fi order to approve once, what the
 * Sentinel sees now, and what happened while the person was away. The Sentinel is plain rules with no model in it.
 */

type Call = ReturnType<typeof useAssistantCall>;
const send = (call: Call, request: DesktopRequest): Promise<unknown> => call(request.method, request.path, request.body);

// ------------------------------------------------------------------------------------------------------- the switches

export type SwitchBusy = "watch" | "act" | "standalone" | null;

export interface SwitchesProps {
  supported: boolean;
  settings: DesktopSettingsView;
  watching: boolean;
  collectorError: string | null;
  standalone: DesktopStandaloneView | null;
  busy: SwitchBusy;
  error: string | null;
  /** The confirmation dialog of the "keep running" switch is open. */
  asking: boolean;
  onWatch(on: boolean): void;
  onAct(on: boolean): void;
  /** The "keep running" switch was flipped: on only opens the dialog, off acts at once. */
  onStandalone(on: boolean): void;
  onConfirmKeep(): void;
  onCancelKeep(): void;
}

/**
 * Watch, Act and "keep running when the window is closed". The last one sets up a start at sign-in, so turning it on opens a
 * dialog that says what will be created, and only that dialog's confirm button sets it up. The tab and the Settings page both
 * render this view, so they show the same dialog.
 */
export function DesktopSwitchesView(props: SwitchesProps) {
  const off = !props.supported;
  const busy = props.busy !== null;
  const standaloneOn = props.standalone?.registered === true;
  return (
    <>
      {off ? (
        <div className="mt-6">
          <Notice>Desktop mode watches Windows PCs. This computer runs something else, so everything here stays off.</Notice>
        </div>
      ) : null}
      <Section title="Desktop mode">
        <Row label="Watch the Wi-Fi" description="Reads what Windows records about your Wi-Fi and keeps a history on this PC. Plain rules, no model, and nothing leaves the PC. Off until you switch it on.">
          <Toggle checked={props.settings.watch} label="Watch the Wi-Fi" disabled={off || busy} onChange={props.onWatch} />
        </Row>
        {props.collectorError ? <div className="border-t border-line px-4 py-2 text-xs text-warn-text">The reader of the Windows log stopped: {props.collectorError}</div> : null}
        <Row label="Let the approved order act" description="With this on, the order you approved reconnects the Wi-Fi by itself when it drops, with no question asked, also when you are away. It needs Watch on and the order approved. Off until you switch it on.">
          <Toggle checked={props.settings.act} label="Let the approved order act" disabled={off || busy} onChange={props.onAct} />
        </Row>
        <Row
          label="Keep running when the window is closed"
          description={`Starts at sign-in, as you and not as administrator, so the order carries on when Ancilla is closed. Right after a restart, before you sign in, nothing of Ancilla runs: Windows' own auto-connect is what works then.${props.standalone ? ` ${standaloneLine(props.standalone)}` : " Off until you switch it on."}`}
        >
          <div className="flex items-center gap-2">
            {props.busy === "standalone" ? <Spinner size={14} label="Starting in the background" /> : null}
            <Toggle checked={standaloneOn} label="Keep running when the window is closed" disabled={off || busy || props.standalone?.available !== true} onChange={props.onStandalone} />
          </div>
        </Row>
        {props.busy === "standalone" ? (
          <div role="status" className="border-t border-line px-4 py-2 text-xs text-muted">
            Setting it up. Starting it in the background can take up to 20 seconds.
          </div>
        ) : null}
        {props.error ? (
          <div className="border-t border-line px-4 py-2">
            <Notice tone="error">{props.error}</Notice>
          </div>
        ) : null}
      </Section>
      <KeepRunningDialog open={props.asking} onConfirm={props.onConfirmKeep} onCancel={props.onCancelKeep} />
    </>
  );
}

/**
 * What the person is asked before the Sentinel is set to start at sign-in: what will be created on their Windows account, in plain
 * words, and how it is taken away. The switch only opens this. The confirm button is the one thing that sets it up; the cancel
 * button, Escape and a click outside all mean no, and send nothing.
 */
export function KeepRunningDialog(props: { open: boolean; onConfirm(): void; onCancel(): void }) {
  return (
    <Modal
      open={props.open}
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
      title="Keep the Sentinel running when the window is closed?"
      description="This changes your Windows sign-in, so it asks first."
    >
      <ul className="mt-3 list-disc space-y-1.5 pl-5 text-sm text-muted">
        <li>
          It creates a scheduled task named &quot;Ancilla Sentinel&quot;, for your own Windows account only. The task starts the Sentinel when you sign in, with your own rights and no administrator prompt, and Windows starts it again if it stops.
        </li>
        <li>If Windows does not allow the task, it adds a start entry to your own Run list instead. That starts the Sentinel at sign-in too, but nothing restarts it there if it stops.</li>
        <li>Turning the switch off removes the task or the entry, and so does uninstalling Ancilla.</li>
        <li>What runs is the same plain-rules Sentinel as in this window, in a small process of its own. It has no AI in it. Starting it can take up to 20 seconds.</li>
      </ul>
      <div className="mt-5 flex justify-end gap-2">
        <Button variant="ghost" onClick={props.onCancel}>
          Cancel
        </Button>
        <Button variant="accent" onClick={props.onConfirm}>
          Set it up and keep it running
        </Button>
      </div>
    </Modal>
  );
}

/**
 * What the switches read and do, for the Settings page and for this tab: one place, so that they never disagree. `light` is for a
 * page that only shows the switches: it reads the saved settings, which starts nothing, instead of the status, which starts the
 * Sentinel on a machine whose owner never asked for it.
 */
export function useDesktopSwitches(bump: number, changed: () => void, light = false): { status: DesktopStatusView | null; standalone: DesktopStandaloneView | null; props: SwitchesProps | null; loadError: string | null } {
  const call = useAssistantCall();
  const reads = switchesReads(light);
  const full = useAssistantData<DesktopStatusView>(reads.status, bump);
  const saved = useAssistantData<DesktopSettingsReply>(reads.settings, bump);
  const standalone = useAssistantData<{ standalone: DesktopStandaloneView }>("/desktop/standalone", bump);
  const [busy, setBusy] = useState<SwitchBusy>(null);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const run = useCallback(
    async (which: Exclude<SwitchBusy, null>, work: () => Promise<unknown>): Promise<void> => {
      setBusy(which);
      setError(null);
      try {
        await work();
      } catch (e) {
        setError(errorMessage(e));
      } finally {
        setBusy(null);
        changed();
      }
    },
    [changed],
  );
  const basis = light
    ? saved.data
      ? { supported: saved.data.supported, settings: saved.data.settings, watching: saved.data.settings.watch, collectorError: null }
      : null
    : full.data
      ? { supported: full.data.supported, settings: full.data.settings, watching: full.data.watching, collectorError: full.data.collector.state === "failed" ? full.data.collector.lastError : null }
      : null;
  // The one call that registers something on this PC: only the confirm button of the dialog sends it (turning the switch off sends
  // the call that removes it). It can take up to 20 s, which the switch shows as progress.
  const keep = keepRunningControls(asking, setAsking, (request) => void run("standalone", () => send(call, request)));
  const props: SwitchesProps | null = basis
    ? {
        ...basis,
        standalone: standalone.data?.standalone ?? null,
        busy,
        error,
        asking,
        onWatch: (on) => void run("watch", () => send(call, desktopRequests.setting({ watch: on }))),
        onAct: (on) => void run("act", () => send(call, desktopRequests.setting({ act: on }))),
        onStandalone: keep.onSwitch,
        onConfirmKeep: keep.onConfirm,
        onCancelKeep: keep.onCancel,
      }
    : null;
  return { status: light ? null : full.data, standalone: standalone.data?.standalone ?? null, props, loadError: light ? saved.error : full.error };
}

/** The same three switches inside the Settings page, which only reads the saved settings: looking at Settings starts nothing. */
export function DesktopSwitches(props: { bump: number; changed: () => void; light?: boolean }) {
  const { props: switches, loadError } = useDesktopSwitches(props.bump, props.changed, props.light === true);
  if (!switches) return loadError ? <Notice tone="error">{loadError}</Notice> : <p className="mt-6 text-sm text-subtle">Looking at Desktop mode...</p>;
  return <DesktopSwitchesView {...switches} />;
}

// ----------------------------------------------------------------------------------------------------------- the tab

export function DesktopPanel(props: { changed: () => void; bump: number }) {
  const { status, props: switches, loadError } = useDesktopSwitches(props.bump, props.changed);
  const findings = useAssistantData<{ findings: DesktopFindingView[] }>("/desktop/findings?limit=200", props.bump);
  const digest = useAssistantData<{ digest: DesktopDigestView }>("/desktop/digest", props.bump);
  if (!status || !switches) return loadError ? <div className="mt-6"><Notice tone="error">{loadError}</Notice></div> : <p className="mt-6 text-sm text-subtle">Looking at Desktop mode...</p>;
  const away = findings.data?.findings.find((finding) => finding.kind === "away-summary") ?? null;
  const line = digest.data ? digestLine(digest.data.digest) : null;
  return (
    <div>
      <div className="mt-6">
        <Notice>
          Desktop mode watches this PC with plain rules, no model, and can keep your Wi-Fi connected. You start with everything off. The order below is approved once, on this card, and then it acts alone: nothing asks you anything when the connection drops.
        </Notice>
      </div>
      <DesktopSwitchesView {...switches} />
      <Section title="The order">
        <div className="p-3">
          <OrderSection status={status} bump={props.bump} changed={props.changed} />
        </div>
      </Section>
      <NowSection status={status} line={line} />
      {away ? <AwaySummary finding={away} /> : null}
    </div>
  );
}

function OrderSection(props: { status: DesktopStatusView; bump: number; changed: () => void }) {
  const call = useAssistantCall();
  const profiles = useAssistantData<DesktopProfilesView>("/desktop/profiles", props.bump);
  const order: DesktopOrderView = props.status.order;
  const [picked, setPicked] = useState<string[] | null>(null);
  const [typedBackup, setTypedBackup] = useState<string | null>(null);
  const [extra, setExtra] = useState<string[]>([]);
  const [busy, setBusy] = useState<OrderBusy>(null);
  const [error, setError] = useState<string | null>(null);
  const kept = picked ?? startingPick(profiles.data, order);
  const backup = typedBackup ?? order.manifest?.fallback ?? "";
  const choices = networkChoices(profiles.data, order, [...extra, ...kept]);
  const run = async (which: Exclude<OrderBusy, null>, work: () => Promise<unknown>, after?: () => void): Promise<void> => {
    setBusy(which);
    setError(null);
    try {
      await work();
      after?.();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
      props.changed();
    }
  };
  return (
    <OrderCardView
      order={order}
      settings={props.status.settings}
      watching={props.status.watching}
      choices={choices}
      kept={kept}
      fallback={backup}
      edited={isEdited(order, kept, backup)}
      busy={busy}
      error={error}
      onKeep={(name, on) => setPicked(on ? [...kept.filter((n) => n !== name), name] : kept.filter((n) => n !== name))}
      onAdd={(name) => {
        setExtra((names) => [...names.filter((n) => n !== name), name]);
        setPicked([...kept.filter((n) => n !== name), name]);
      }}
      onFallback={setTypedBackup}
      // Saving shows the order as the server will keep it, with its own fingerprint: the approval is a separate click, on that.
      onSave={() =>
        void run("save", () => send(call, desktopRequests.saveOrder(order, kept, backup)), () => {
          setPicked(null);
          setTypedBackup(null);
        })
      }
      // The pin that was shown on the card: the server refuses it if the order changed after it was read.
      onApprove={() => void run("approve", () => send(call, desktopRequests.approve(order)))}
      onRevoke={() => void run("revoke", () => send(call, desktopRequests.revoke()))}
      onDryRun={(on) => void run("dryRun", () => send(call, desktopRequests.setting({ dryRun: on })))}
    />
  );
}

// ------------------------------------------------------------------------------------------------- what it sees now

const SEVERITY_TONE = { minor: "plain", warn: "warn", critical: "danger" } as const;

function NowSection(props: { status: DesktopStatusView; line: string | null }) {
  const { status } = props;
  const presence = status.presence;
  const where =
    presence.state === "away"
      ? `Away since ${presence.since ? new Date(presence.since).toLocaleTimeString() : "a while ago"}${presence.reason ? ` (${presence.reason === "locked" ? "the screen is locked" : presence.reason === "idle" ? "no activity" : "the PC slept"})` : ""}.`
      : presence.state === "here"
        ? "You are here."
        : "Not known yet.";
  const wifi = { unknown: "Not known yet", connected: "Connected", connecting: "Connecting", disconnected: "Disconnected" }[status.wifi.state];
  return (
    <Section title="Right now">
      <Row label="Wi-Fi" description={status.watching ? undefined : "Watch is off, so nothing is being read."}>
        <Chip tone={status.wifi.state === "connected" ? "ok" : status.wifi.state === "disconnected" ? "danger" : "plain"}>{wifi}</Chip>
      </Row>
      <Row label="You" description={where} />
      {status.open.length === 0 ? (
        <Row label="Open findings" description="Nothing needs a look." />
      ) : (
        status.open.map((finding) => (
          <Row key={finding.id} label={<span className="flex flex-wrap items-center gap-2">{finding.title} <Chip tone={SEVERITY_TONE[finding.severity]}>{finding.severity}</Chip></span>} description={finding.detail} />
        ))
      )}
      {props.line ? <Row label="The last day" description={props.line} /> : null}
    </Section>
  );
}

// ------------------------------------------------------------------------------------------- while you were away

const AWAY_SEEN_KEY = "ancilla.desktop.awaySeen";

function awaySeen(): string | null {
  try {
    return window.localStorage.getItem(AWAY_SEEN_KEY);
  } catch {
    return null;
  }
}

/** What happened during the newest absence, shown until the person has read it. */
export function AwaySummaryView(props: { finding: DesktopFindingView; now: number; onDismiss(): void }) {
  const { finding } = props;
  return (
    <Section title="While you were away">
      <div className="px-4 py-3">
        <p className="flex flex-wrap items-center gap-2 text-sm text-fg">
          {finding.title}
          <Chip tone={SEVERITY_TONE[finding.severity]}>{finding.severity === "minor" ? "quiet" : "something happened"}</Chip>
        </p>
        <p className="mt-1 text-xs text-muted [overflow-wrap:anywhere]">{finding.detail}</p>
        <div className="mt-2 flex items-center gap-3">
          <span className="text-xs text-subtle">Back {ago(finding.updatedAt, props.now)}.</span>
          <Button size="xs" variant="ghost" onClick={props.onDismiss}>
            Got it
          </Button>
        </div>
      </div>
    </Section>
  );
}

function AwaySummary(props: { finding: DesktopFindingView }) {
  const [seen, setSeen] = useState<string | null>(awaySeen);
  if (seen === props.finding.id) return null;
  return (
    <AwaySummaryView
      finding={props.finding}
      now={Date.now()}
      onDismiss={() => {
        try {
          window.localStorage.setItem(AWAY_SEEN_KEY, props.finding.id);
        } catch {
          /* the summary then shows again next time: harmless */
        }
        setSeen(props.finding.id);
      }}
    />
  );
}
