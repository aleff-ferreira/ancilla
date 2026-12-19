import { Popover } from "radix-ui";
import { useState } from "react";
import { useApp, useController } from "../../app/context.js";
import type { MachineStatusView, SafetyEventRecord } from "../../types.js";
import { FLOATING } from "../ui/overlays.js";
import { ShieldWarningIcon, StopCircleIcon, WarningIcon } from "../ui/icons.js";
import { Button, cn } from "../ui/primitives.js";

function formatEventTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return String(ts);
  }
}

function summarizeEvent(ev: SafetyEventRecord): string {
  const base = ev.type.replace(/_/g, " ");
  return ev.reason ? `${base}: ${ev.reason}` : base;
}

function capabilityTags(status: MachineStatusView): string[] {
  const tags: string[] = [];
  if (status.capabilities.ax) tags.push("AX");
  if (status.capabilities.hid) tags.push("HID");
  if (status.capabilities.screenCapture) tags.push("Screen");
  if (status.capabilities.windowManage) tags.push("Windows");
  if (status.capabilities.clipboard) tags.push("Clipboard");
  if (status.capabilities.multiDisplay) tags.push("Multi-display");
  return tags;
}

/**
 * Header-safe persistent machine-control status pill withPopover status breakdown and 1-click Emergency Stop / Reset.
 */
export function MachineStatusPill(props: { className?: string; compact?: boolean }) {
  const ctrl = useController();
  const status = useApp((s) => s.machineStatus);
  const statusError = useApp((s) => s.machineStatusError);
  const stopping = useApp((s) => Boolean(s.busy["machine:stop"]));
  const resetting = useApp((s) => Boolean(s.busy["machine:reset"]));
  const [open, setOpen] = useState(false);

  if (!status && !statusError) {
    return null;
  }

  if (!status) {
    return (
      <button
        type="button"
        onClick={() => void ctrl.loadMachineStatus()}
        title={statusError ?? "Machine control status unavailable"}
        aria-label="Retry loading machine control status"
        className={cn(
          "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-line bg-sunken/85 px-2 text-xs text-muted shadow-[var(--rim-top)] transition-colors hover:bg-hover hover:text-fg",
          props.className,
        )}
      >
        <WarningIcon size={12} className="shrink-0 text-warn-text" />
        <span className={props.compact ? "sr-only @min-[480px]:not-sr-only" : undefined}>Machine offline</span>
      </button>
    );
  }

  const halted = status.emergencyStopped;
  const lease = status.activeLease;
  const heldCount = status.heldInputs.length;
  const caps = capabilityTags(status);
  const recent = status.recentSafetyEvents.slice(-5).reverse();

  const statusToneClass = halted
    ? "border-danger/35 bg-danger-soft text-danger-text shadow-[var(--rim-top)]"
    : lease
      ? "border-warn-line bg-warn-soft text-warn-text shadow-[var(--rim-top)]"
      : "border-line bg-sunken/85 text-muted shadow-[var(--rim-top)] hover:bg-hover hover:text-fg";

  const statusLabel = halted
    ? "Machine Halted"
    : lease
      ? `Lease: ${lease.callerType}`
      : props.compact
        ? "Machine"
        : `Machine (${status.backend})`;

  return (
    <div className={cn("inline-flex shrink-0 items-center gap-1", props.className)} data-no-drag>
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger asChild>
          <button
            type="button"
            title={statusLabel}
            aria-label={`Machine control status: ${statusLabel}`}
            className={cn(
              "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border px-2 text-xs font-medium transition-[background-color,border-color,color,box-shadow] duration-150",
              props.compact ? "max-w-[92px] @min-[480px]:max-w-[120px] @min-[720px]:max-w-[180px]" : "max-w-[140px] @min-[720px]:max-w-[180px]",
              statusToneClass,
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                halted ? "bg-danger" : lease ? "bg-warn" : "bg-ok",
              )}
            />
            <span className={cn("truncate", props.compact && !halted && !lease && "hidden @min-[480px]:inline")}>{statusLabel}</span>
            {heldCount > 0 ? (
              <span className="shrink-0 rounded bg-bg/50 px-1 font-mono text-[10px] tabular-nums">{heldCount}</span>
            ) : null}
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            side="bottom"
            align="end"
            sideOffset={6}
            {...FLOATING}
            className="pop z-[var(--z-dropdown)] w-[min(340px,calc(100dvw-24px))] rounded-xl border border-line bg-raised p-3 text-xs text-fg shadow-pop outline-none"
          >
            <div className="flex items-center justify-between gap-2 border-b border-line pb-2">
              <div className="min-w-0">
                <p className="font-semibold text-fg">
                  Machine Control · {status.backend}
                  {status.capabilities.displayServer ? ` (${status.capabilities.displayServer})` : ""}
                </p>
                <p className="text-2xs text-muted">
                  {halted
                    ? "Emergency stop active — all GUI/OS actions halted"
                    : lease
                      ? `Write lease held by ${lease.callerType} (${lease.callerId})`
                      : "Ready — parallel reads allowed, writes serialized"}
                </p>
              </div>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => void ctrl.loadMachineStatus()}
                aria-label="Refresh machine control status"
              >
                Refresh
              </Button>
            </div>

            {caps.length > 0 ? (
              <div className="mt-2 flex flex-wrap gap-1">
                {caps.map((cap) => (
                  <span key={cap} className="rounded-md bg-sunken px-1.5 py-0.5 text-2xs text-muted">
                    {cap}
                  </span>
                ))}
              </div>
            ) : null}

            {status.capabilities.degradedReasons && status.capabilities.degradedReasons.length > 0 ? (
              <p className="mt-2 rounded-md bg-warn-soft/50 px-2 py-1 text-2xs text-warn-text">
                Degraded: {status.capabilities.degradedReasons.join("; ")}
              </p>
            ) : null}

            <div className="mt-2 space-y-1 text-2xs text-muted">
              <div className="flex justify-between gap-2">
                <span>Held inputs</span>
                <span className="font-mono text-fg tabular-nums">{heldCount}</span>
              </div>
              {lease ? (
                <div className="flex justify-between gap-2">
                  <span>Active action</span>
                  <span className="truncate font-mono text-fg">{lease.action ?? lease.callerId}</span>
                </div>
              ) : null}
              {status.boundTarget ? (
                <div className="flex justify-between gap-2">
                  <span>Bound process</span>
                  <span className="truncate font-mono text-fg tabular-nums">
                    {status.boundTarget.appName ? `${status.boundTarget.appName} ` : ""}pid {status.boundTarget.pid}
                  </span>
                </div>
              ) : null}
            </div>

            {recent.length > 0 ? (
              <div className="mt-2.5 border-t border-line pt-2">
                <p className="mb-1 text-2xs font-medium text-subtle">Recent safety events</p>
                <ul className="max-h-28 space-y-1 overflow-y-auto">
                  {recent.map((ev, idx) => (
                    <li key={`${ev.type}-${ev.id}-${ev.timestampMs}-${idx}`} className="flex items-baseline justify-between gap-2 text-2xs">
                      <span className="min-w-0 truncate text-fg">{summarizeEvent(ev)}</span>
                      <span className="shrink-0 font-mono text-subtle tabular-nums">{formatEventTime(ev.timestampMs)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <div className="mt-3 flex items-center justify-end gap-2 border-t border-line pt-2">
              {halted ? (
                <Button
                  size="xs"
                  variant="accent"
                  loading={resetting}
                  onClick={() => void ctrl.resetEmergencyStop()}
                >
                  Reset Emergency Stop
                </Button>
              ) : (
                <Button
                  size="xs"
                  variant="danger"
                  loading={stopping}
                  onClick={() => void ctrl.triggerEmergencyStop("ui_header_stop")}
                >
                  <StopCircleIcon size={12} /> Emergency Stop
                </Button>
              )}
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>

      {halted ? (
        <Button
          size="xs"
          variant="accent"
          loading={resetting}
          className="shrink-0"
          aria-label="Reset machine emergency stop"
          title="Reset machine emergency stop"
          onClick={() => void ctrl.resetEmergencyStop()}
        >
          <span className={props.compact ? "hidden @min-[680px]:inline" : undefined}>Reset Stop</span>
          {props.compact ? <span aria-hidden="true" className="@min-[680px]:hidden">Reset</span> : null}
        </Button>
      ) : (
        <Button
          size="xs"
          variant="danger"
          loading={stopping}
          className="shrink-0"
          aria-label="Emergency stop machine control"
          title="Immediately halt machine control and release held inputs"
          onClick={() => void ctrl.triggerEmergencyStop("ui_header_stop")}
        >
          <StopCircleIcon size={12} />
          <span className={props.compact ? "sr-only @min-[680px]:not-sr-only" : undefined}>E-Stop</span>
        </Button>
      )}
    </div>
  );
}

/**
 * Prominent alert banner rendered when `machineStatus.emergencyStopped` is true.
 */
export function MachineHaltedBanner(props: { className?: string }) {
  const ctrl = useController();
  const status = useApp((s) => s.machineStatus);
  const resetting = useApp((s) => Boolean(s.busy["machine:reset"]));

  if (!status?.emergencyStopped) {
    return null;
  }

  const es = status.emergencyState;
  const releasedCount = es.lastReleasedInputs.length;

  return (
    <div
      role="alert"
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger/35 bg-danger-soft px-3.5 py-2.5 text-xs text-danger-text shadow-[var(--rim-top)]",
        props.className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <ShieldWarningIcon size={16} className="mt-0.5 shrink-0 text-danger" />
        <div className="min-w-0">
          <p className="font-semibold text-fg">
            Machine Control Emergency Stopped
          </p>
          <p className="mt-0.5 text-danger-text">
            {es.reason ? `Reason: ${es.reason}` : "Global emergency-stop latch is active."}
            {es.haltedAt ? ` · Halted at ${formatEventTime(es.haltedAt)}` : ""}
            {releasedCount > 0 ? ` · Released ${releasedCount} held input${releasedCount === 1 ? "" : "s"}` : ""}
          </p>
        </div>
      </div>
      <Button
        size="xs"
        variant="accent"
        loading={resetting}
        aria-label="Reset machine emergency stop"
        onClick={() => void ctrl.resetEmergencyStop()}
      >
        Reset Emergency Stop
      </Button>
    </div>
  );
}

/**
 * Compact 1-line machine status + Emergency Stop / Reset row for SidebarBottomBar.
 */
export function SidebarMachineRow() {
  const ctrl = useController();
  const status = useApp((s) => s.machineStatus);
  const stopping = useApp((s) => Boolean(s.busy["machine:stop"]));
  const resetting = useApp((s) => Boolean(s.busy["machine:reset"]));

  if (!status) {
    return null;
  }

  const halted = status.emergencyStopped;
  const lease = status.activeLease;

  return (
    <div className="flex items-center justify-between gap-2 rounded-lg border border-line/70 bg-raised/65 px-2 py-1 shadow-[var(--rim-top)]">
      <div className="flex min-w-0 items-center gap-1.5 text-2xs">
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            halted ? "bg-danger" : lease ? "bg-warn" : "bg-ok",
          )}
        />
        <span className={cn("truncate font-medium", halted ? "text-danger-text" : lease ? "text-warn-text" : "text-muted")}>
          {halted
            ? "Machine halted"
            : lease
              ? `Machine: ${lease.callerType}`
              : `Machine ready (${status.backend})`}
        </span>
      </div>
      {halted ? (
        <Button
          size="xs"
          variant="accent"
          loading={resetting}
          className="h-5 px-1.5 text-2xs"
          aria-label="Reset machine emergency stop"
          onClick={() => void ctrl.resetEmergencyStop()}
        >
          Reset
        </Button>
      ) : (
        <Button
          size="xs"
          variant="danger"
          loading={stopping}
          className="h-5 px-1.5 text-2xs"
          aria-label="Emergency stop machine control"
          onClick={() => void ctrl.triggerEmergencyStop("sidebar_emergency_stop")}
        >
          <StopCircleIcon size={11} /> E-Stop
        </Button>
      )}
    </div>
  );
}
