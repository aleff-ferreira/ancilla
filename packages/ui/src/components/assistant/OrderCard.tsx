import { useState } from "react";
import { approvalState, commandLines, limitLines, missingForArmed, type NetworkChoice } from "../../model/desktop.js";
import type { DesktopOrderView, DesktopSettingsView } from "../../types.js";
import { Button, Toggle } from "../ui/primitives.js";
import { Chip, Notice } from "./parts.js";

/**
 * The standing order "keep Wi-Fi connected", as a card to read and approve once. It shows the order exactly as it is saved, in plain
 * words (written by the server from the order itself, never from what anything said about it), what it will run, its limits and the
 * fingerprint the approval is for. The approval is the person's one consent: after it the order acts alone, and nothing here ever
 * asks them anything at the moment the connection drops. Change a network and the fingerprint changes, so it is approved again.
 */

export type OrderBusy = "save" | "approve" | "revoke" | "dryRun" | null;

export interface OrderCardProps {
  order: DesktopOrderView | null;
  settings: DesktopSettingsView;
  watching: boolean;
  /** The networks to pick from, and the ones picked now. */
  choices: NetworkChoice[];
  kept: readonly string[];
  /** The backup network typed or picked; empty means none. */
  fallback: string;
  /** The picks differ from the saved order: what is read below is not what would be approved, so approving waits for a save. */
  edited: boolean;
  busy: OrderBusy;
  error: string | null;
  onKeep(name: string, on: boolean): void;
  onAdd(name: string): void;
  onFallback(name: string): void;
  onSave(): void;
  onApprove(): void;
  onRevoke(): void;
  onDryRun(on: boolean): void;
}

const STATE_CHIP = {
  none: { label: "Not set up", tone: "plain" },
  "needs-approval": { label: "Waiting for your approval", tone: "warn" },
  approved: { label: "Approved", tone: "ok" },
} as const;

export function OrderCardView(props: OrderCardProps) {
  const { order } = props;
  const state = approvalState(order);
  const chip = STATE_CHIP[state];
  const missing = missingForArmed(order, props.settings, props.watching);
  const armed = order?.keeper.armed === true;
  const busy = props.busy !== null;
  const shown = order?.manifest && !props.edited ? order : null;
  const noNetwork = props.kept.length === 0;
  return (
    <div role="group" aria-label="The Wi-Fi order" className="ancilla-surface-elevated w-full space-y-3 rounded-xl p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium text-fg">Keep Wi-Fi connected</h3>
        <Chip tone={chip.tone}>{chip.label}</Chip>
        {armed ? <Chip tone="ok">Acting by itself</Chip> : null}
      </div>
      <p className="text-xs leading-relaxed text-muted">
        You approve this once, here. After that it works alone: when the connection drops it reconnects it by itself, whether you are at the PC or away, and it never asks you anything at that moment. Nothing it does needs your password, administrator rights or a click.
      </p>

      <fieldset className="space-y-1.5" disabled={busy}>
        <legend className="text-xs font-medium text-fg">Networks it keeps connected</legend>
        {props.choices.length === 0 ? <p className="text-xs text-subtle">No Wi-Fi network is known yet. Connect to one, or type its name below.</p> : null}
        <ul className="space-y-1">
          {props.choices.map((choice) => (
            <li key={choice.name}>
              <label className="flex min-w-0 items-center gap-2 text-sm text-fg">
                <input type="checkbox" checked={props.kept.includes(choice.name)} onChange={(event) => props.onKeep(choice.name, event.currentTarget.checked)} className="size-3.5 shrink-0 accent-accent" />
                <span className="min-w-0 [overflow-wrap:anywhere]">{choice.name}</span>
                {choice.connected ? <Chip tone="accent">connected now</Chip> : null}
              </label>
            </li>
          ))}
        </ul>
        <AddNetwork disabled={busy} onAdd={props.onAdd} />
      </fieldset>

      <div className="space-y-1">
        <label htmlFor="order-backup" className="text-xs font-medium text-fg">
          Backup network (optional)
        </label>
        <input
          id="order-backup"
          list="order-backup-names"
          value={props.fallback}
          disabled={busy}
          onChange={(event) => props.onFallback(event.currentTarget.value)}
          placeholder="No backup network configured"
          autoComplete="off"
          className="h-8 w-full min-w-0 rounded-lg border border-transparent bg-sunken px-2.5 text-sm text-fg outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-focus shadow-well"
        />
        <datalist id="order-backup-names">
          {props.choices.filter((choice) => !props.kept.includes(choice.name)).map((choice) => (
            <option key={choice.name} value={choice.name} />
          ))}
        </datalist>
        <p className="text-xs text-subtle">It moves to this network only when the ones above cannot be reached. Leave it empty for none.</p>
      </div>

      {props.edited ? (
        <Notice>You changed the networks. Save to read the order as it will be, then approve that.</Notice>
      ) : null}

      {shown?.manifest ? (
        <>
          <ul aria-label="What it will do" className="space-y-1.5 rounded-lg border border-transparent bg-sunken/70 px-3 py-2 text-xs text-fg shadow-well">
            {shown.summary.map((line, index) => (
              <li key={index} className="[overflow-wrap:anywhere]">
                {line}
              </li>
            ))}
          </ul>
          <div className="space-y-1">
            <p className="text-xs font-medium text-fg">What it will run, and nothing else</p>
            <ul aria-label="What it will run" className="space-y-1">
              {commandLines(shown.manifest).map((line) => (
                <li key={line} className="[overflow-wrap:anywhere]">
                  <code className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[11px] text-fg shadow-tag">{line}</code>
                </li>
              ))}
            </ul>
          </div>
          <dl aria-label="Its limits" className="grooves rounded-lg border border-transparent bg-sunken/70 px-3 py-1 text-xs shadow-well">
            {limitLines(shown.manifest).map((line) => (
              <div key={line.label} className="grid grid-cols-[minmax(6rem,auto)_1fr] gap-x-3 py-1.5">
                <dt className="shrink-0 font-medium text-muted">{line.label}</dt>
                <dd className="min-w-0 text-fg [overflow-wrap:anywhere]">{line.text}</dd>
              </div>
            ))}
          </dl>
          <p className="text-xs leading-relaxed text-subtle">
            Fingerprint {shown.pin?.slice(0, 12)}. Approving covers exactly this and nothing else; if anything above changes, you approve again.
            {shown.approved && shown.approvedAt !== null ? ` Approved ${new Date(shown.approvedAt).toLocaleString()}.` : ""}
          </p>
        </>
      ) : null}

      {props.error ? <Notice tone="error">{props.error}</Notice> : null}

      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        {props.edited || !order?.manifest ? (
          <Button size="sm" variant="accent" disabled={busy || noNetwork} loading={props.busy === "save"} onClick={props.onSave}>
            {order?.manifest ? "Save and read the order" : "Read the order"}
          </Button>
        ) : state === "needs-approval" ? (
          <Button size="sm" variant="accent" disabled={busy} loading={props.busy === "approve"} onClick={props.onApprove}>
            Approve, once
          </Button>
        ) : (
          <Button size="sm" variant="ghost" disabled={busy} loading={props.busy === "revoke"} onClick={props.onRevoke}>
            Take the approval back
          </Button>
        )}
        {noNetwork ? <span className="text-xs text-subtle">Pick at least one network.</span> : null}
      </div>

      <div className="flex flex-wrap items-start justify-between gap-3 groove-t pt-3">
        <div className="min-w-[13rem] flex-1">
          <p className="text-sm text-fg">Rehearse only</p>
          <p className="mt-0.5 text-xs text-muted">It does everything except run the commands: each one is written to the audit as &quot;would have run&quot;. Off by default; it can only make the order do less.</p>
        </div>
        <Toggle checked={props.settings.dryRun} label="Rehearse only: do not run the commands" disabled={busy} onChange={props.onDryRun} />
      </div>

      <p className="text-xs text-muted" role="status">
        {armed
          ? "It is on and acting by itself."
          : `It is not acting yet. To start it: ${missing.length > 0 ? missing.join(", then ") : "wait for the Sentinel to start"}.`}
      </p>
    </div>
  );
}

/** A network the log has not mentioned yet, by name (a phone's hotspot the PC has not met, say). The server checks the name. */
function AddNetwork(props: { disabled: boolean; onAdd(name: string): void }) {
  const [name, setName] = useState("");
  const add = (): void => {
    const trimmed = name.trim();
    if (trimmed === "") return;
    props.onAdd(trimmed);
    setName("");
  };
  return (
    <div className="flex items-center gap-2 pt-1">
      <input
        aria-label="Add a network by name"
        value={name}
        disabled={props.disabled}
        onChange={(event) => setName(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            add();
          }
        }}
        placeholder="Add a network by name"
        autoComplete="off"
        className="h-8 w-full min-w-0 rounded-lg border border-transparent bg-sunken px-2.5 text-sm text-fg outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-focus shadow-well"
      />
      <Button size="sm" variant="secondary" disabled={props.disabled || name.trim() === ""} onClick={add}>
        Add
      </Button>
    </div>
  );
}
