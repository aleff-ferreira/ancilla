import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useApp, useController, useNow } from "../../app/context.js";
import { durationText } from "../../model/crew.js";
import { formatTokens } from "../../model/format.js";
import { providerBadgeName } from "../../model/models.js";
import {
  ORCHESTRATOR_PHASE_LABEL,
  ORCHESTRATOR_STATUS_LABEL,
  TELEMETRY_BURST_DECAY_MS,
  computeTelemetryBurstEnergy,
  extractActiveFaultLines,
  formatDispatchPlacementLabel,
  hasHarborIntegrityAlert,
  orchestratorLive,
  orchestratorParticipationBadgeText,
  orderDispatchesByBlueprint,
  shortExecutionModeLabel,
  summarizeClaimPool,
  summarizeRunParticipation,
  waveKindToSynapticEdgeKind,
} from "../../model/orchestrator.js";
import {
  ProceduralCanvas,
  drawSynapticField2D,
  isDarkThemeActive,
  useReducedMotionPreference,
  useRenderCapabilities,
  type ConduitTone,
  type ProceduralCanvasFrame,
  type SynapticConduitItem,
  type SynapticConvergenceSpec,
  type SynapticFaultLineItem,
  type SynapticNodeItem,
  type SynapticPoint,
} from "../../rendering/index.js";
import type {
  OrchestratorArtifactView,
  OrchestratorChangeEventInput,
  OrchestratorDispatchView,
  OrchestratorResilienceView,
  OrchestratorRunView,
  OrchestratorWaveView,
  OrchestratorWorkspaceAccess,
} from "../../types.js";
import {
  BrainIcon,
  CaretDownIcon,
  CaretRightIcon,
  CheckCircleIcon,
  CircleDashedIcon,
  ClockIcon,
  CpuIcon,
  FileTextIcon,
  ShieldCheckIcon,
  StopCircleIcon,
  TreeStructureIcon,
  WarningCircleIcon,
  WrenchIcon,
} from "./orchestratorIcons.js";
import { CopyButton, Markdown } from "../ui/Markdown.js";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/overlays.js";
import { Button, cn } from "../ui/primitives.js";
import { PixelLoader } from "../ui/sourced.js";

const FOLD_SYNTHESIS_LINES = 26;

const CHANGE_KIND_DEFAULTS: Readonly<
  Record<
    OrchestratorChangeEventInput["kind"],
    { action: OrchestratorChangeEventInput["action"]; premiseId: string; placeholder: string }
  >
> = {
  evidence: { action: "update", premiseId: "ev:context", placeholder: "e.g. Benchmark result updated or source file changed" },
  requirement: { action: "update", premiseId: "req:mission", placeholder: "e.g. Add rollback plan requirement" },
  assumption: { action: "invalidate", premiseId: "assump:primary", placeholder: "e.g. Cache TTL assumption no longer holds" },
  permission: { action: "revoke", premiseId: "perm:workspace", placeholder: "e.g. Freeze writes for audit review" },
};

function recoveryActionTone(action: string): string {
  if (action === "survive-alt" || action === "early-cutoff" || action === "late-admit") {
    return "bg-ok-soft text-ok-text";
  }
  if (action === "full-restart" || action === "midflight-abort" || action === "stale-reject" || action === "implicit-dep-caught") {
    return "bg-warn-soft text-warn-text";
  }
  return "bg-cyber-soft text-cyber-text";
}

function validityBadgeMeta(state: string | undefined): { label: string; tone: string } | null {
  switch (state) {
    case "survived-via-alt":
      return { label: "Alt-survived", tone: "bg-ok-soft/80 text-ok-text" };
    case "early-cutoff-preserved":
      return { label: "Early-cutoff", tone: "bg-ok-soft/80 text-ok-text" };
    case "invalidated":
      return { label: "Invalidated", tone: "bg-warn-soft/80 text-warn-text" };
    case "correlated-compromised":
      return { label: "Correlated fault", tone: "bg-danger-soft/80 text-danger-text" };
    case "superseded":
      return { label: "Superseded", tone: "bg-sunken text-subtle" };
    case "stale-rejected":
      return { label: "Stale rejected", tone: "bg-warn-soft/80 text-warn-text" };
    default:
      return null;
  }
}

/**
 * Compact inline panel for injecting live evidence, requirement, assumption, or permission
 * updates into an active orchestration run without leaving the thread.
 */
export function OrchestratorLiveChangeComposer({
  premises,
  currentAccess,
  busy,
  onSubmit,
  onCancel,
}: {
  premises: readonly OrchestratorResilienceView["premises"][number][];
  currentAccess: OrchestratorWorkspaceAccess;
  busy?: boolean;
  onSubmit: (change: OrchestratorChangeEventInput) => void;
  onCancel: () => void;
}) {
  const [kind, setKind] = useState<OrchestratorChangeEventInput["kind"]>("evidence");
  const [action, setAction] = useState<OrchestratorChangeEventInput["action"]>("update");
  const [premiseId, setPremiseId] = useState("ev:context");
  const [summary, setSummary] = useState("");
  const [newWorkspaceAccess, setNewWorkspaceAccess] = useState<OrchestratorWorkspaceAccess>(
    currentAccess === "read-only" ? "workspace-write" : "read-only",
  );

  const selectKind = (nextKind: OrchestratorChangeEventInput["kind"]) => {
    setKind(nextKind);
    const defaults = CHANGE_KIND_DEFAULTS[nextKind];
    setAction(defaults.action);
    const matchingPremise = premises.find((p) => p.kind === nextKind && p.status === "valid");
    setPremiseId(matchingPremise?.id ?? defaults.premiseId);
  };

  const quickPremises = useMemo(() => {
    const isSystem = (id: string) => id === "req:mission" || id === "perm:workspace";
    return [...premises]
      .sort((a, b) => {
        const aSys = isSystem(a.id) ? 1 : 0;
        const bSys = isSystem(b.id) ? 1 : 0;
        if (aSys !== bSys) return aSys - bSys;
        const aValid = a.status === "valid" ? 0 : 1;
        const bValid = b.status === "valid" ? 0 : 1;
        return aValid - bValid;
      })
      .slice(0, 6);
  }, [premises]);

  const canSubmit = !busy && premiseId.trim().length > 0 && summary.trim().length > 0;

  return (
    <form
      data-live-change-composer="true"
      onSubmit={(e) => {
        e.preventDefault();
        if (!canSubmit) return;
        onSubmit({
          kind,
          action,
          premiseId: premiseId.trim(),
          summary: summary.trim(),
          ...(kind === "permission" ? { newWorkspaceAccess } : {}),
        });
      }}
      className="flex flex-col gap-2 rounded-xl border border-cyber-line/45 bg-sunken/60 p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-[10px] font-semibold tracking-wider text-cyber-text uppercase">
          Inject Live State Change
        </span>
        <div className="flex flex-wrap items-center gap-1">
          {(["evidence", "requirement", "assumption", "permission"] as const).map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => selectKind(k)}
              className={cn(
                "h-6 rounded-md border px-2 font-mono text-[10px] font-medium capitalize transition-colors",
                kind === k
                  ? "border-cyber-line bg-cyber-soft/80 text-cyber-text"
                  : "border-line/70 bg-raised/60 text-muted hover:text-fg",
              )}
            >
              {k}
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[120px_160px_minmax(0,1fr)]">
        <select
          aria-label="Change action"
          value={action}
          onChange={(e) => setAction(e.currentTarget.value as OrchestratorChangeEventInput["action"])}
          className="h-8 rounded-lg border border-line/80 bg-raised px-2 font-mono text-[11px] text-fg outline-none focus:border-brand-line"
        >
          <option value="update">update</option>
          <option value="invalidate">invalidate</option>
          <option value="add">add</option>
          <option value="revoke">revoke</option>
        </select>

        <input
          type="text"
          aria-label="Premise ID"
          value={premiseId}
          onChange={(e) => setPremiseId(e.currentTarget.value)}
          placeholder={CHANGE_KIND_DEFAULTS[kind].premiseId}
          className="h-8 rounded-lg border border-line/80 bg-raised px-2.5 font-mono text-[11px] text-fg outline-none placeholder:text-subtle focus:border-brand-line"
        />

        <input
          type="text"
          autoFocus
          aria-label="Change summary"
          value={summary}
          onChange={(e) => setSummary(e.currentTarget.value)}
          placeholder={CHANGE_KIND_DEFAULTS[kind].placeholder}
          className="h-8 rounded-lg border border-line/80 bg-raised px-2.5 text-xs text-fg outline-none placeholder:text-subtle focus:border-brand-line"
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {kind === "permission" ? (
            <div className="flex items-center gap-1">
              <span className="font-mono text-[10px] text-subtle uppercase">Access:</span>
              {(["read-only", "workspace-write", "full"] as const).map((acc) => (
                <button
                  key={acc}
                  type="button"
                  onClick={() => setNewWorkspaceAccess(acc)}
                  className={cn(
                    "h-6 rounded-md border px-2 font-mono text-[10px] transition-colors",
                    newWorkspaceAccess === acc
                      ? "border-brand-line bg-brand-soft/65 text-brand-text"
                      : "border-line/70 bg-raised/60 text-muted hover:text-fg",
                  )}
                >
                  {acc}
                </button>
              ))}
            </div>
          ) : quickPremises.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1">
              <span className="font-mono text-[10px] text-subtle">Tracked:</span>
              {quickPremises.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    setKind(p.kind);
                    setAction(CHANGE_KIND_DEFAULTS[p.kind].action);
                    setPremiseId(p.id);
                  }}
                  className="rounded bg-raised px-1.5 py-0.5 font-mono text-[10px] text-muted transition-colors hover:text-fg"
                >
                  {p.id}
                </button>
              ))}
            </div>
          ) : null}
        </div>

        <div className="flex items-center gap-1.5">
          <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" size="sm" variant="primary" disabled={!canSubmit}>
            Apply change
          </Button>
        </div>
      </div>
    </form>
  );
}

function DispatchStatusGlyph({
  status,
  abortedStale = false,
  runLive = true,
}: {
  status: OrchestratorDispatchView["status"];
  abortedStale?: boolean;
  runLive?: boolean;
}) {
  if (abortedStale) {
    return <StopCircleIcon size={14} className="shrink-0 text-warn" />;
  }
  switch (status) {
    case "running":
      return runLive ? <PixelLoader small /> : <ClockIcon size={14} className="shrink-0 text-subtle" />;
    case "completed":
      return <CheckCircleIcon size={14} className="shrink-0 text-ok" />;
    case "failed":
      return <WarningCircleIcon size={14} className="shrink-0 text-danger" />;
    case "timed_out":
      return <ClockIcon size={14} className="shrink-0 text-danger" />;
    case "cancelled":
      return <StopCircleIcon size={14} className="shrink-0 text-subtle" />;
    default:
      return <CircleDashedIcon size={14} className="shrink-0 text-subtle" />;
  }
}

export function ArtifactInspector({
  dispatch,
  artifact,
}: {
  dispatch: OrchestratorDispatchView;
  artifact: OrchestratorArtifactView | null;
}) {
  const placementLabel = formatDispatchPlacementLabel(dispatch);
  const overheadMs =
    typeof dispatch.decisionOverheadMs === "number" && Number.isFinite(dispatch.decisionOverheadMs)
      ? dispatch.decisionOverheadMs
      : null;
  const hasPlacementMeta = Boolean(placementLabel || dispatch.placementReason || overheadMs !== null);

  return (
    <div className="mt-2.5 flex flex-col gap-3 rounded-xl border border-cyber/35 bg-sunken/75 p-4 text-xs shadow-[var(--ao-contact)]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line/60 pb-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded bg-cyber-soft px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-cyber-text">
            {artifact?.artifactId ?? dispatch.dispatchId}
          </span>
          <span className="font-semibold text-fg">{dispatch.callsign}</span>
          <span className="text-muted">({dispatch.displayLabel})</span>
          {artifact?.verdict ? (
            <span
              className={cn(
                "rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase",
                artifact.verdict === "verified"
                  ? "bg-ok-soft text-ok-text"
                  : artifact.verdict === "contradicted"
                    ? "bg-danger-soft text-danger-text"
                    : "bg-warn-soft text-warn-text",
              )}
            >
              Verdict: {artifact.verdict}
            </span>
          ) : null}
          {artifact?.confidence ? (
            <span
              className={cn(
                "rounded-md px-1.5 py-0.5 font-mono text-[10px]",
                artifact.confidence === "low" ? "bg-warn-soft text-warn-text" : "bg-active text-muted",
              )}
            >
              Confidence: {artifact.confidence}
            </span>
          ) : null}
          {artifact?.certainty ? (
            <span
              className={cn(
                "shrink-0 whitespace-nowrap rounded-md px-1.5 py-0.5 font-mono text-[10px] font-medium",
                artifact.certainty.shouldVerify ? "bg-warn-soft text-warn-text" : "bg-ok-soft/75 text-ok-text",
              )}
              title={
                (artifact.certainty.reasons ?? []).length > 0
                  ? artifact.certainty.reasons.join(" · ")
                  : `Mean entropy ${Number.isFinite(artifact.certainty.meanEntropyNats) ? artifact.certainty.meanEntropyNats.toFixed(2) : "—"} nats · margin ${Number.isFinite(artifact.certainty.meanMargin) ? artifact.certainty.meanMargin.toFixed(2) : "—"}`
              }
            >
              {artifact.certainty.shouldVerify
                ? `Low certainty · H=${Number.isFinite(artifact.certainty.meanEntropyNats) ? artifact.certainty.meanEntropyNats.toFixed(2) : "—"}`
                : `Certain · H=${Number.isFinite(artifact.certainty.meanEntropyNats) ? artifact.certainty.meanEntropyNats.toFixed(2) : "—"}`}
            </span>
          ) : null}
        </div>
        {artifact?.content ? <CopyButton text={artifact.content} label="Copy artifact" /> : null}
      </div>

      {hasPlacementMeta ? (
        <div
          data-inspector-placement="true"
          className="flex flex-wrap items-center gap-2 rounded-lg border border-line/60 bg-raised/65 px-2.5 py-1.5 font-mono text-[10.5px] text-muted"
        >
          <span className="font-semibold tracking-wider text-subtle uppercase">Placement</span>
          {placementLabel ? (
            <span className="rounded bg-cyber-soft/80 px-1.5 py-0.5 text-cyber-text">
              {placementLabel}
            </span>
          ) : null}
          {dispatch.placementReason ? (
            <span className="text-fg/90">{dispatch.placementReason}</span>
          ) : null}
          {overheadMs !== null ? (
            <span className="ml-auto text-subtle tabular-nums">
              {overheadMs < 1 ? overheadMs.toFixed(2) : overheadMs.toFixed(1)} ms
            </span>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-col gap-1">
        <span className="font-mono text-[10px] font-semibold tracking-wider text-subtle uppercase">
          Delegated Instructions
        </span>
        <p className="leading-relaxed whitespace-pre-wrap text-muted">{dispatch.instructions}</p>
      </div>

      {artifact?.filesModified.length ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-mono text-[10px] font-semibold tracking-wider text-subtle uppercase">
            Files Modified:
          </span>
          {artifact.filesModified.map((f) => (
            <code key={f} className="rounded bg-raised px-1.5 py-0.5 font-mono text-[11px] text-brand-text">
              {f}
            </code>
          ))}
        </div>
      ) : null}

      {((artifact?.atomicClaims?.length ?? 0) > 0 || (artifact?.evidenceSources?.length ?? 0) > 0) ? (
        <details className="rounded-lg border border-line/60 bg-raised/60 px-2.5 py-2 text-[11px]">
          <summary className="cursor-pointer font-mono text-[10px] font-semibold tracking-wider text-subtle uppercase">
            Structured Claims &amp; Evidence Sources ({artifact?.atomicClaims?.length ?? 0} claims · {artifact?.evidenceSources?.length ?? 0} sources)
          </summary>
          <div className="mt-2 flex flex-col gap-2">
            {artifact?.atomicClaims?.length ? (
              <div className="flex flex-col gap-1">
                {artifact.atomicClaims.map((cl) => (
                  <div key={cl.claimId} className="flex flex-wrap items-baseline gap-1.5 text-fg/90">
                    <span
                      className={cn(
                        "rounded px-1 py-0.5 font-mono text-[9.5px] uppercase",
                        cl.polarity === "refute"
                          ? "bg-danger-soft text-danger-text"
                          : cl.polarity === "caveat"
                            ? "bg-warn-soft text-warn-text"
                            : "bg-ok-soft/75 text-ok-text",
                      )}
                    >
                      {cl.polarity}
                    </span>
                    {cl.isUnshared ? (
                      <span className="rounded bg-cyber-soft px-1 py-0.5 font-mono text-[9.5px] text-cyber-text">
                        unshared
                      </span>
                    ) : null}
                    <span className="leading-snug">{cl.statement}</span>
                  </div>
                ))}
              </div>
            ) : null}
            {artifact?.evidenceSources?.length ? (
              <div className="flex flex-wrap gap-1.5 border-t border-line/40 pt-1.5">
                {artifact.evidenceSources.map((src) => (
                  <code
                    key={src.sourceId}
                    className={cn(
                      "rounded px-1.5 py-0.5 font-mono text-[10px]",
                      src.verifiedByTool ? "bg-ok-soft/60 text-ok-text" : "bg-sunken text-muted",
                    )}
                    title={src.snippet}
                  >
                    {src.locator}
                  </code>
                ))}
              </div>
            ) : null}
          </div>
        </details>
      ) : null}

      {dispatch.error ? (
        <div className="rounded-lg border border-danger/35 bg-danger-soft p-2.5 text-danger-text">
          {dispatch.error}
        </div>
      ) : artifact ? (
        <div className="flex flex-col gap-1.5">
          <span className="font-mono text-[10px] font-semibold tracking-wider text-subtle uppercase">
            Executor Output
          </span>
          <div className="max-h-[360px] overflow-y-auto rounded-lg border border-line/60 bg-raised/85 p-3">
            <Markdown text={artifact.content} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

function WaveSection({
  wave,
  blueprintExecutors,
  artifactsById,
  selectedDispatchId,
  onSelectDispatch,
  defaultCollapsed = false,
  runLive = true,
}: {
  wave: OrchestratorWaveView;
  blueprintExecutors: readonly OrchestratorRunView["blueprint"]["executors"][number][];
  artifactsById: ReadonlyMap<string, OrchestratorArtifactView>;
  selectedDispatchId: string | null;
  onSelectDispatch: (dispatchId: string) => void;
  defaultCollapsed?: boolean;
  runLive?: boolean;
}) {
  const orderedDispatches = useMemo(
    () => orderDispatchesByBlueprint(wave.dispatches, blueprintExecutors),
    [wave.dispatches, blueprintExecutors],
  );
  const selectedDispatch = orderedDispatches.find((d) => d.dispatchId === selectedDispatchId) ?? null;
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const isOpen = selectedDispatch !== null ? true : (userExpanded ?? !defaultCollapsed);

  const completedCount = orderedDispatches.filter((d) => d.status === "completed").length;
  const failedCount = orderedDispatches.filter((d) => d.status === "failed" || d.status === "timed_out").length;
  const runningCount = runLive ? orderedDispatches.filter((d) => d.status === "running" && !d.abortedStale).length : 0;
  const waveKindLabel =
    wave.kind === "verify"
      ? "Verify"
      : wave.kind === "refine"
        ? "Refine"
        : wave.kind === "repair"
          ? "Repair"
          : wave.kind === "restart"
            ? "Restart"
            : wave.kind === "hedge"
              ? "Hedge"
              : wave.kind === "canary"
                ? "Canary"
                : wave.kind === "debate"
                  ? "Debate"
                  : "Execute";

  return (
    <div className="flex flex-col gap-2.5 rounded-xl border border-line/70 bg-sunken/35 p-3 shadow-[var(--rim-top)]">
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setUserExpanded((prev) => !(prev ?? !defaultCollapsed))}
        className="-m-1 flex flex-wrap items-center gap-2 rounded-lg p-1 text-left transition-colors hover:bg-hover/60"
      >
        <span className="inline-flex size-4 shrink-0 items-center justify-center text-subtle">
          {isOpen ? <CaretDownIcon size={11} /> : <CaretRightIcon size={11} />}
        </span>
        <span
          className={cn(
            "inline-flex items-center rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase",
            wave.kind === "verify"
              ? "bg-brand-soft text-brand-text"
              : wave.kind === "refine" || wave.kind === "repair"
                ? "bg-ok-soft text-ok-text"
                : wave.kind === "debate" || wave.kind === "restart"
                  ? "bg-warn-soft text-warn-text"
                  : "bg-cyber-soft text-cyber-text",
          )}
        >
          Wave {wave.wave} · {waveKindLabel}
        </span>
        <span className="min-w-0 flex-1 truncate text-xs font-semibold text-fg">{wave.goal}</span>
        <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] text-subtle tabular-nums">
          {runningCount > 0 ? (
            <span className="text-cyber-text">{runningCount} firing</span>
          ) : failedCount > 0 ? (
            <span className="text-danger-text">{failedCount} failed</span>
          ) : (
            <span className="text-ok-text">
              {completedCount}/{wave.dispatches.length} done
            </span>
          )}
        </span>
      </button>

      {isOpen ? (
        <>
          {wave.orchestratorThought ? (
            <p className="text-xs leading-relaxed text-muted">{wave.orchestratorThought}</p>
          ) : null}

          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
        {orderedDispatches.map((d) => {
          const artifact = d.artifactId ? artifactsById.get(d.artifactId) ?? null : null;
          const isSelected = selectedDispatchId === d.dispatchId;
          const shortMode =
            d.mode === "workspace-write" ? "Write" : d.mode === "pure-inference" ? "Pure" : d.mode === "visual" ? "Visual" : "Read";

          return (
            <button
              key={d.dispatchId}
              type="button"
              onClick={() => onSelectDispatch(d.dispatchId)}
              data-dispatch-status={d.status}
              data-aborted-stale={d.abortedStale ? "true" : undefined}
              className={cn(
                "orchestrator-node group flex flex-col gap-2 rounded-xl border p-3 text-left shadow-[var(--rim-top)] transition-[border-color,background-color,box-shadow] duration-150",
                isSelected
                  ? "border-cyber bg-raised shadow-[var(--shadow-soft)]"
                  : d.abortedStale
                    ? "border-warn-line/75 bg-raised/85"
                    : d.status === "running" && runLive
                      ? "border-cyber/55 bg-raised/90"
                      : d.status === "failed" || d.status === "timed_out"
                        ? "border-danger/40 bg-danger-soft/35"
                        : "border-line/75 bg-raised/70 hover:border-line-strong hover:bg-raised",
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <DispatchStatusGlyph status={d.status} abortedStale={Boolean(d.abortedStale)} runLive={runLive} />
                  <span className="max-w-[46%] shrink-0 truncate font-mono text-[11px] font-semibold text-fg">
                    {d.callsign}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-2xs text-subtle">
                    {d.displayLabel}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <span className="rounded bg-sunken px-1.5 py-px font-mono text-[10px] text-subtle">
                    {providerBadgeName(d.providerId)}
                  </span>
                  <span
                    className={cn(
                      "rounded px-1.5 py-px font-mono text-[10px] font-medium",
                      d.mode === "workspace-write"
                        ? "bg-brand-soft/80 text-brand-text"
                        : d.mode === "pure-inference"
                          ? "bg-ion-soft/80 text-ion-text"
                          : d.mode === "visual"
                            ? "bg-warn-soft/85 text-warn-text"
                            : "bg-cyber-soft/80 text-cyber-text",
                    )}
                  >
                    {shortMode}
                  </span>
                </div>
              </div>

              <div className="text-xs font-medium text-fg/95 [overflow-wrap:anywhere]">{d.taskTitle}</div>

              {(() => {
                const valBadge = validityBadgeMeta(artifact?.validityState);
                const placementLabel = formatDispatchPlacementLabel(d);
                const hasBadges = Boolean(
                  placementLabel ||
                    d.perspective ||
                    d.retried ||
                    d.abortedStale ||
                    d.staleRejected ||
                    d.duplicateRejected ||
                    d.lateAdmitted ||
                    valBadge,
                );
                if (!hasBadges) return null;
                const placementTitle = [
                  placementLabel,
                  d.placementReason ?? null,
                  typeof d.decisionOverheadMs === "number" && Number.isFinite(d.decisionOverheadMs)
                    ? `${d.decisionOverheadMs < 1 ? d.decisionOverheadMs.toFixed(2) : d.decisionOverheadMs.toFixed(1)} ms placement`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <div className="flex flex-wrap items-center gap-1">
                    {placementLabel ? (
                      <span
                        data-dispatch-placement={placementLabel}
                        title={placementTitle}
                        className="rounded bg-cyber-soft/80 px-1.5 py-px font-mono text-[9.5px] text-cyber-text"
                      >
                        {placementLabel}
                      </span>
                    ) : null}
                    {d.perspective ? (
                      <span className="rounded bg-sunken/90 px-1.5 py-px font-mono text-[9.5px] text-muted">
                        {d.perspective}
                      </span>
                    ) : null}
                    {d.retried ? (
                      <span className="rounded bg-warn-soft/80 px-1.5 py-px font-mono text-[9.5px] text-warn-text">
                        Serial recovery
                      </span>
                    ) : null}
                    {d.abortedStale ? (
                      <span className="rounded bg-warn-soft/80 px-1.5 py-px font-mono text-[9.5px] text-warn-text">
                        Aborted stale
                      </span>
                    ) : null}
                    {d.staleRejected ? (
                      <span className="rounded bg-warn-soft/80 px-1.5 py-px font-mono text-[9.5px] text-warn-text">
                        Stale rejected
                      </span>
                    ) : null}
                    {d.duplicateRejected ? (
                      <span className="rounded bg-cyber-soft/80 px-1.5 py-px font-mono text-[9.5px] text-cyber-text">
                        Dup blocked
                      </span>
                    ) : null}
                    {d.lateAdmitted ? (
                      <span className="rounded bg-ok-soft/80 px-1.5 py-px font-mono text-[9.5px] text-ok-text">
                        Late admitted
                      </span>
                    ) : null}
                    {valBadge ? (
                      <span className={cn("rounded px-1.5 py-px font-mono text-[9.5px]", valBadge.tone)}>
                        {valBadge.label}
                      </span>
                    ) : null}
                  </div>
                );
              })()}

              {(d.activity || d.preview || d.error) ? (
                <p
                  className={cn(
                    "line-clamp-2 text-2xs leading-relaxed",
                    d.error ? "text-danger-text" : "text-muted",
                  )}
                >
                  {d.error ?? d.preview ?? d.activity}
                </p>
              ) : null}

              <div className="mt-auto flex flex-wrap items-center gap-x-2.5 gap-y-1 pt-0.5 font-mono text-[10.5px] text-subtle tabular-nums">
                {d.artifactId ? (
                  <span className="font-semibold text-brand-text">{d.artifactId}</span>
                ) : null}
                {artifact?.verdict ? (
                  <span
                    className={cn(
                      "font-semibold uppercase",
                      artifact.verdict === "verified" ? "text-ok-text" : "text-warn-text",
                    )}
                  >
                    {artifact.verdict}
                  </span>
                ) : null}
                {artifact?.certainty?.shouldVerify ? (
                  <span
                    className="shrink-0 whitespace-nowrap rounded bg-warn-soft px-1 py-px font-semibold text-warn-text"
                    title={(artifact.certainty.reasons ?? []).join(" · ") || "Elevated token entropy flagged for cross-family audit"}
                  >
                    Low certainty
                  </span>
                ) : null}
                {d.toolCalls > 0 ? (
                  <span className="inline-flex items-center gap-1">
                    <WrenchIcon size={10} />
                    {d.toolCalls}
                  </span>
                ) : null}
                {d.durationMs !== null ? <span>{durationText(d.durationMs)}</span> : null}
                {d.usage && d.usage.totalTokens > 0 ? <span>{formatTokens(d.usage.totalTokens)} tok</span> : null}
                {d.dependsOnArtifacts.length > 0 ? (
                  <span className="text-cyber-text">← {d.dependsOnArtifacts.join(",")}</span>
                ) : null}
              </div>
            </button>
          );
        })}
      </div>

          {selectedDispatch ? (
            <ArtifactInspector
              dispatch={selectedDispatch}
              artifact={selectedDispatch.artifactId ? artifactsById.get(selectedDispatch.artifactId) ?? null : null}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function clipFlowLabel(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1).replace(/[-_\s]+$/, "")}…`;
}

function normalizeConvergenceRatio(score: number): number {
  if (!Number.isFinite(score)) return 0;
  return Math.max(0, Math.min(1, score > 1 ? score / 100 : score));
}

function formatTruthfulPct(value: number, isUnitRatio: boolean): string {
  const raw = isUnitRatio ? value * 100 : value;
  if (!Number.isFinite(raw)) return "0%";
  const clamped = Math.max(0, Math.min(100, raw));
  if (clamped >= 100) return "100%";
  if (clamped > 99) {
    // Never round 99.x% up to 100%
    const floored = Math.floor(clamped * 10) / 10;
    return `${floored % 1 === 0 ? floored.toFixed(0) : floored.toFixed(1)}%`;
  }
  const rounded = Math.round(clamped * 10) / 10;
  return `${rounded % 1 === 0 ? rounded.toFixed(0) : rounded.toFixed(1)}%`;
}

function modeConduitTone(mode: OrchestratorDispatchView["mode"]): ConduitTone {
  switch (mode) {
    case "workspace-write":
      return "brand";
    case "pure-inference":
      return "ion";
    case "visual":
      return "warn";
    default:
      return "cyber";
  }
}

function modeColorVar(mode: OrchestratorDispatchView["mode"]): string {
  switch (mode) {
    case "workspace-write":
      return "var(--brand)";
    case "pure-inference":
      return "var(--ion)";
    case "visual":
      return "var(--warn)";
    default:
      return "var(--cyber)";
  }
}

function dispatchBorderStyle(
  status: OrchestratorDispatchView["status"],
  abortedStale: boolean,
  isSelected: boolean,
  runLive: boolean,
): string {
  if (isSelected) return "border-cyber bg-raised shadow-[var(--shadow-soft)]";
  if (abortedStale) return "border-warn-line/75 bg-raised/85";
  if (status === "failed" || status === "timed_out") return "border-danger/60 bg-danger-soft/20";
  if (status === "completed") return "border-ok/55 bg-raised/95";
  if (status === "running" && runLive) return "border-cyber/75 bg-raised/95 shadow-[var(--ao-contact)]";
  if (status === "queued") return "border-dashed border-line-strong/80 bg-raised/75";
  return "border-line/75 bg-raised/85";
}

function dispatchDotColor(
  status: OrchestratorDispatchView["status"],
  mode: OrchestratorDispatchView["mode"],
  abortedStale: boolean,
  runLive: boolean,
): string {
  if (abortedStale) return "var(--warn)";
  if (status === "failed" || status === "timed_out") return "var(--danger)";
  if (status === "completed") return "var(--ok)";
  if (status === "running" && runLive) return "var(--cyber)";
  if (status === "cancelled") return "var(--fg-subtle)";
  return modeColorVar(mode);
}

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export interface FlowCanvasSpec {
  readonly conduits: readonly (SynapticConduitItem & { readonly burstId?: string })[];
  readonly nodes: readonly SynapticNodeItem[];
  readonly faultLines: readonly SynapticFaultLineItem[];
  readonly harborAlert: boolean;
  readonly convergence: SynapticConvergenceSpec | null;
}

export interface FlowDispatchGeometry {
  readonly left: SynapticPoint;
  readonly right: SynapticPoint;
  readonly center: SynapticPoint;
}

export function buildFlowTopologySpec(params: {
  run: OrchestratorRunView;
  live: boolean;
  artifactsById: ReadonlyMap<string, OrchestratorArtifactView>;
  selectedDispatchId: string | null;
  shownWaves: readonly OrchestratorWaveView[];
  leadPort: SynapticPoint;
  synthPort: SynapticPoint;
  synthCenter: SynapticPoint;
  synthSize: { readonly width: number; readonly height: number };
  dispatchBoxes: ReadonlyMap<string, FlowDispatchGeometry>;
  planBoxes: ReadonlyMap<string, { readonly left: SynapticPoint }>;
  leadActive: boolean;
  synthActive: boolean;
  synthCompleted: boolean;
}): FlowCanvasSpec {
  const {
    run,
    live,
    artifactsById,
    selectedDispatchId,
    shownWaves,
    leadPort,
    synthPort,
    synthCenter,
    synthSize,
    dispatchBoxes,
    planBoxes,
    leadActive,
    synthActive,
    synthCompleted,
  } = params;

  const hasWaves = shownWaves.length > 0;
  const harborAlert = hasHarborIntegrityAlert(run.harborSummary);
  const conduits: Array<SynapticConduitItem & { readonly burstId?: string }> = [];
  const nodes: SynapticNodeItem[] = [
    { x: leadPort.x, y: leadPort.y, r: 2.7, tone: "brand", active: leadActive, halo: leadActive },
    {
      x: synthPort.x,
      y: synthPort.y,
      r: 2.7,
      tone: harborAlert ? "danger" : synthCompleted ? "ok" : synthActive ? "cyber" : "muted",
      active: synthActive,
      halo: synthActive || synthCompleted || harborAlert,
    },
  ];
  const faultLines: SynapticFaultLineItem[] = [];

  if (hasWaves) {
    const placedByArtifact = new Map<
      string,
      { waveIdx: number; left: SynapticPoint; right: SynapticPoint; center: SynapticPoint; dispatch: OrchestratorDispatchView }
    >();
    const placedCols: Array<
      Array<{ waveIdx: number; left: SynapticPoint; right: SynapticPoint; center: SynapticPoint; dispatch: OrchestratorDispatchView }>
    > = [];

    shownWaves.forEach((w, wIdx) => {
      const col: Array<{
        waveIdx: number;
        left: SynapticPoint;
        right: SynapticPoint;
        center: SynapticPoint;
        dispatch: OrchestratorDispatchView;
      }> = [];
      for (const d of w.dispatches) {
        const box = dispatchBoxes.get(d.dispatchId);
        if (!box) continue;
        const item = { waveIdx: wIdx, left: box.left, right: box.right, center: box.center, dispatch: d };
        col.push(item);
        if (d.artifactId) placedByArtifact.set(d.artifactId, item);

        const isEffectiveRunning = live && d.status === "running" && !d.abortedStale;
        const nTone: ConduitTone = d.abortedStale
          ? "warn"
          : d.status === "failed" || d.status === "timed_out"
            ? "danger"
            : d.status === "completed"
              ? "ok"
              : isEffectiveRunning
                ? "cyber"
                : "muted";
        nodes.push({ x: box.left.x, y: box.left.y, r: 2, tone: nTone, active: isEffectiveRunning, halo: false });
        nodes.push({ x: box.right.x, y: box.right.y, r: 2, tone: nTone, active: isEffectiveRunning, halo: false });
      }
      placedCols.push(col);
    });

    // (a) Lead -> Wave 1 dispatches, plus explicit inter-wave dependencies & Lead-dispatched nodes
    placedCols.forEach((col, wIdx) => {
      const waveKind = shownWaves[wIdx]?.kind ?? "dispatch";
      col.forEach((target, idx) => {
        const d = target.dispatch;
        const isAbortedStale = Boolean(d.abortedStale);
        const isEffectiveRunning = live && d.status === "running" && !isAbortedStale;
        const isFailed = d.status === "failed" || d.status === "timed_out";
        const isDone = d.status === "completed";
        const isSelected = selectedDispatchId === d.dispatchId;

        if (wIdx === 0) {
          const edgeKind = waveKindToSynapticEdgeKind(waveKind, { fromLead: true });
          conduits.push({
            from: leadPort,
            to: target.left,
            kind: edgeKind,
            tone: isAbortedStale ? "warn" : isFailed ? "danger" : isDone ? "ok" : isEffectiveRunning ? "cyber" : modeConduitTone(d.mode),
            active: isEffectiveRunning,
            abortedStale: isAbortedStale,
            bidirectional: edgeKind === "debate",
            weight: isSelected ? 1.4 : 1,
            phaseOffset: idx * 0.25,
            gateAt: isEffectiveRunning ? 0.52 : undefined,
            burstId: d.dispatchId,
          });
          return;
        }

        // (b) Explicit artifact dependencies & verification targets ONLY (zero fake fallback edges!)
        let linkedFromPriorWave = false;
        if (d.verifyArtifactId) {
          const verifySrc = placedByArtifact.get(d.verifyArtifactId);
          if (verifySrc && verifySrc.waveIdx < wIdx) {
            linkedFromPriorWave = true;
            conduits.push({
              from: verifySrc.right,
              to: target.left,
              kind: "verify",
              tone: isAbortedStale ? "warn" : isFailed ? "danger" : isDone ? "ok" : "ion",
              active: isEffectiveRunning,
              abortedStale: isAbortedStale,
              weight: isSelected || selectedDispatchId === verifySrc.dispatch.dispatchId ? 1.45 : 1,
              phaseOffset: idx * 0.22,
              gateAt: 0.5,
              burstId: d.dispatchId,
            });
          }
        }

        for (const artId of d.dependsOnArtifacts) {
          if (artId === d.verifyArtifactId) continue;
          const src = placedByArtifact.get(artId);
          if (!src || src.waveIdx >= wIdx) continue;
          linkedFromPriorWave = true;
          const depKind = waveKindToSynapticEdgeKind(waveKind, { isVerify: false });
          conduits.push({
            from: src.right,
            to: target.left,
            kind: depKind,
            tone: isAbortedStale
              ? "warn"
              : isFailed
                ? "danger"
                : isDone
                  ? "brand"
                  : isEffectiveRunning
                    ? "cyber"
                    : "muted",
            active: isEffectiveRunning,
            abortedStale: isAbortedStale,
            bidirectional: depKind === "debate",
            weight: isSelected || selectedDispatchId === src.dispatch.dispatchId ? 1.45 : 1,
            phaseOffset: idx * 0.22,
            gateAt: isEffectiveRunning ? 0.5 : undefined,
            burstId: d.dispatchId,
          });
        }

        // If Lead dispatched a later-wave node independently (no prior artifact refs), wire from Lead
        if (!linkedFromPriorWave) {
          const leadEdgeKind = waveKindToSynapticEdgeKind(waveKind, { fromLead: true });
          conduits.push({
            from: leadPort,
            to: target.left,
            kind: leadEdgeKind,
            tone: isAbortedStale ? "warn" : isFailed ? "danger" : isDone ? "ok" : isEffectiveRunning ? "cyber" : modeConduitTone(d.mode),
            active: isEffectiveRunning,
            abortedStale: isAbortedStale,
            bidirectional: leadEdgeKind === "debate",
            weight: isSelected ? 1.4 : 1,
            phaseOffset: idx * 0.25,
            gateAt: isEffectiveRunning ? 0.5 : undefined,
            burstId: d.dispatchId,
          });
        }
      });
    });

    // (c) Committed non-stale blackboard artifacts -> Synthesis (energized only during synthesizing)
    for (const col of placedCols) {
      for (const item of col) {
        const d = item.dispatch;
        const hasCommittedArtifact = Boolean(d.artifactId && artifactsById.has(d.artifactId) && !d.abortedStale);
        if (!hasCommittedArtifact) continue;
        const isSelected = selectedDispatchId === d.dispatchId;
        conduits.push({
          from: item.right,
          to: synthPort,
          kind: "synth",
          tone: synthCompleted ? "ok" : synthActive ? "cyber" : "ok",
          active: synthActive,
          weight: isSelected ? 1.45 : 1,
          phaseOffset: 0.2,
          gateAt: synthActive ? 0.55 : undefined,
          burstId: `synth:${d.dispatchId}`,
        });
      }
    }

    // (d) ClaimPool faultLines & contested/falsified hypotheses (strictly 0 when absent/resolved)
    const activeFaults = extractActiveFaultLines(run);
    for (const fl of activeFaults) {
      const endpoints = fl.artifactIds
        .map((id) => placedByArtifact.get(id))
        .filter((x): x is NonNullable<typeof x> => Boolean(x));
      if (endpoints.length >= 2) {
        faultLines.push({
          claim: fl.claim,
          from: endpoints[0]!.center,
          to: endpoints[1]!.center,
          severity: fl.severity,
        });
      } else if (endpoints.length === 1) {
        faultLines.push({
          claim: fl.claim,
          from: endpoints[0]!.center,
          to: synthPort,
          severity: fl.severity,
        });
      } else {
        faultLines.push({
          claim: fl.claim,
          from: leadPort,
          to: synthPort,
          severity: fl.severity,
        });
      }
    }
  } else {
    // Planning / Initializing stage: Lead -> planned executors (no fake Synthesis streams)
    run.blueprint.executors.forEach((ex, idx) => {
      const box = planBoxes.get(ex.agentKey);
      if (!box) return;
      const tone = modeConduitTone(ex.executionMode);
      nodes.push({ x: box.left.x, y: box.left.y, r: 2, tone, active: leadActive, halo: false });
      conduits.push({
        from: leadPort,
        to: box.left,
        kind: "lead",
        tone: leadActive ? "cyber" : tone,
        active: leadActive,
        phaseOffset: idx * 0.22,
        gateAt: leadActive ? 0.56 : undefined,
        burstId: "__run__",
      });
    });
  }

  // Convergence ring strictly omitted when run.convergence == null
  let convergence: SynapticConvergenceSpec | null = null;
  if (run.convergence) {
    const normalizedScore = normalizeConvergenceRatio(run.convergence.score);
    const conflicts = run.convergence.unresolvedContradictions;
    convergence = {
      x: synthCenter.x,
      y: synthCenter.y,
      radius: Math.max(synthSize.width, synthSize.height) * 0.44,
      score: conflicts > 0 ? Math.min(0.99, normalizedScore) : normalizedScore,
      verificationCoverage: run.convergence.verificationCoverage,
      unresolvedContradictions: conflicts,
      passed: run.synthesisCoherence?.passed,
      fragmentationRiskScore: run.synthesisCoherence?.fragmentationRiskScore,
      unsharedEvidenceRecall: run.synthesisCoherence?.unsharedEvidenceRecall,
      repaired: run.synthesisCoherence?.repaired,
    };
  }

  return { conduits, nodes, faultLines, harborAlert, convergence };
}

interface TelemetrySnapshotEntry {
  readonly toolCalls: number;
  readonly outputTokens: number;
  readonly preview: string | null;
  readonly status: string;
}

/**
 * Living Neural Intelligence Emergence Flow diagram for OrchestratorRunRow.
 * Uses Hybrid ProceduralCanvas + accessible DOM node cards with strict runtime truthfulness:
 * - Zero SVG <feGaussianBlur> or infinite SMIL <animateMotion> loops
 * - Edges drawn ONLY for real runtime relationships (Lead -> dispatch, dependsOnArtifacts / verifyArtifactId, committed blackboard -> Synthesis)
 * - Packet bursts trigger/accelerate strictly on real toolCalls, outputTokens, preview, harborSummary, or stateEpoch updates
 * - Terminal runs never display active pulsing auras; queued & abortedStale dispatches never appear as executing
 */
function OrchestratorLiveFlow({
  run,
  live,
  artifactsById,
  selectedDispatchId,
  onSelectDispatch,
}: {
  run: OrchestratorRunView;
  live: boolean;
  artifactsById: ReadonlyMap<string, OrchestratorArtifactView>;
  selectedDispatchId: string | null;
  onSelectDispatch: (dispatchId: string) => void;
}) {
  const reducedMotion = useReducedMotionPreference();
  const capabilities = useRenderCapabilities();

  const dispatchWaves = useMemo(
    () =>
      run.waves
        .filter((w) => w.dispatches.length > 0)
        .map((w) => ({
          ...w,
          dispatches: orderDispatchesByBlueprint(w.dispatches, run.blueprint.executors),
        })),
    [run.waves, run.blueprint.executors],
  );
  const shownWaves = useMemo(() => dispatchWaves.slice(-3), [dispatchWaves]);
  const participation = useMemo(() => summarizeRunParticipation(run), [run]);
  const hiddenPriorWaves = Math.max(0, dispatchWaves.length - shownWaves.length);
  const hasWaves = shownWaves.length > 0;

  const priorWaveOnlyExecutors = useMemo(() => {
    if (hiddenPriorWaves === 0) return [];
    const shownKeys = new Set<string>();
    const shownCallsigns = new Set<string>();
    for (const w of shownWaves) {
      for (const d of w.dispatches) {
        if (d.agentKey) shownKeys.add(d.agentKey);
        if (d.callsign) shownCallsigns.add(d.callsign);
      }
    }
    return run.blueprint.executors.filter(
      (ex) =>
        participation.participatedKeys.has(ex.agentKey) &&
        !shownKeys.has(ex.agentKey) &&
        !shownCallsigns.has(ex.callsign),
    );
  }, [hiddenPriorWaves, shownWaves, run.blueprint.executors, participation.participatedKeys]);

  const maxNodesInWave = hasWaves
    ? Math.max(1, ...shownWaves.map((w) => Math.max(1, w.dispatches.length)))
    : Math.max(1, run.blueprint.executors.length);
  const dense = maxNodesInWave >= 6;
  const waveCols = hasWaves ? shownWaves.length : 1;

  // Authoritative Lead / Synthesizer aura rules (never active when status is terminal)
  const leadActive =
    live &&
    (run.phase === "planning" ||
      run.phase === "probing" ||
      run.phase === "debating" ||
      run.phase === "synthesizing" ||
      run.status === "running");
  const synthActive = live && run.phase === "synthesizing";
  const hasUnresolvedConflicts = (run.convergence?.unresolvedContradictions ?? 0) > 0;
  const synthCompleted = run.status === "completed" && !hasUnresolvedConflicts;
  const synthLabel = Boolean(run.synthesis) || run.status === "completed"
    ? "Synthesis"
    : synthActive
      ? "Synthesizing…"
      : "Synthesis";
  const synthEyebrow = synthCompleted
    ? "CONVERGED"
    : run.status === "completed" && hasUnresolvedConflicts
      ? "CONFLICTED"
      : run.status === "partial"
        ? "PARTIAL"
        : run.status === "failed"
          ? "FAILED"
          : run.status === "cancelled"
            ? "STOPPED"
            : run.status === "interrupted"
              ? "PAUSED"
              : synthActive
                ? "MERGING"
                : "EMERGENCE";

  // Track real runtime telemetry deltas to trigger genuine 600ms burst packets (never simulated chatter)
  const prevTelemetryRef = useRef<{
    dispatches: Map<string, TelemetrySnapshotEntry>;
    stateEpoch: number;
    runSig: string;
  }>({ dispatches: new Map(), stateEpoch: run.resilience?.stateEpoch ?? 1, runSig: "" });
  const burstUntilRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    const prevMap = prevTelemetryRef.current.dispatches;
    const prevEpoch = prevTelemetryRef.current.stateEpoch;
    const currentEpoch = run.resilience?.stateEpoch ?? 1;
    const nextMap = new Map<string, TelemetrySnapshotEntry>();
    const runSig = `${run.phase}|${run.harborSummary?.status ?? ""}|${run.harborSummary?.executedTests ?? ""}|${currentEpoch}|${run.blackboard.length}`;
    const runChanged = prevTelemetryRef.current.runSig !== "" && prevTelemetryRef.current.runSig !== runSig;

    for (const w of shownWaves) {
      for (const d of w.dispatches) {
        const outTokens = d.usage?.outputTokens ?? 0;
        const prev = prevMap.get(d.dispatchId);
        nextMap.set(d.dispatchId, {
          toolCalls: d.toolCalls,
          outputTokens: outTokens,
          preview: d.preview,
          status: d.status,
        });
        if (
          prev &&
          (d.toolCalls > prev.toolCalls ||
            outTokens > prev.outputTokens ||
            currentEpoch > prevEpoch ||
            (d.preview !== null && d.preview !== prev.preview) ||
            (d.status !== prev.status && d.status === "completed"))
        ) {
          burstUntilRef.current.set(d.dispatchId, nowMs + TELEMETRY_BURST_DECAY_MS);
          if (d.artifactId) burstUntilRef.current.set(`synth:${d.dispatchId}`, nowMs + TELEMETRY_BURST_DECAY_MS);
        }
      }
    }
    if (runChanged || currentEpoch > prevEpoch) {
      burstUntilRef.current.set("__run__", nowMs + TELEMETRY_BURST_DECAY_MS);
    }
    prevTelemetryRef.current = { dispatches: nextMap, stateEpoch: currentEpoch, runSig };
  }, [shownWaves, run.phase, run.harborSummary, run.resilience?.stateEpoch, run.blackboard.length]);

  const stageRef = useRef<HTMLDivElement>(null);
  const leadRef = useRef<HTMLDivElement>(null);
  const synthRef = useRef<HTMLDivElement>(null);
  const nodeRefs = useRef<Map<string, HTMLElement>>(new Map());
  const flowSpecRef = useRef<FlowCanvasSpec>({
    conduits: [],
    nodes: [],
    faultLines: [],
    harborAlert: false,
    convergence: null,
  });
  const [staticRedrawTick, setStaticRedrawTick] = useState(0);

  const registerNodeRef = useCallback((key: string, el: HTMLElement | null) => {
    if (el) nodeRefs.current.set(key, el);
    else nodeRefs.current.delete(key);
  }, []);

  const flowSignature = useMemo(
    () =>
      [
        run.runId,
        run.status,
        run.phase,
        selectedDispatchId ?? "",
        run.blackboard.length,
        extractActiveFaultLines(run).length,
        run.claimPool?.faultLines.length ?? 0,
        run.hypotheses?.filter((h) => {
          const st = typeof h.status === "string" ? h.status.trim().toLowerCase() : "";
          return st === "contested" || st === "falsified";
        }).length ?? 0,
        hasHarborIntegrityAlert(run.harborSummary) ? 1 : 0,
        run.synthesisCoherence ? `${run.synthesisCoherence.passed ? 1 : 0}:${run.synthesisCoherence.repaired ? 1 : 0}` : "none",
        run.convergence ? `${run.convergence.score}:${run.convergence.unresolvedContradictions}` : "none",
        shownWaves
          .map((w) => `${w.wave}:${w.kind}:${w.dispatches.map((d) => `${d.dispatchId}:${d.status}:${d.abortedStale ? 1 : 0}:${d.artifactId ?? ""}`).join(",")}`)
          .join("|"),
      ].join("::"),
    [
      run.runId,
      run.status,
      run.phase,
      selectedDispatchId,
      run.blackboard.length,
      run.claimPool,
      run.hypotheses,
      run.harborSummary,
      run.synthesisCoherence,
      run.convergence,
      shownWaves,
    ],
  );

  const measureFlowGeometry = useCallback(() => {
    const stageEl = stageRef.current;
    const leadEl = leadRef.current;
    const synthEl = synthRef.current;
    if (!stageEl || !leadEl || !synthEl) return;

    const stageBox = stageEl.getBoundingClientRect();
    if (stageBox.width <= 0 || stageBox.height <= 0) return;

    const leadBox = leadEl.getBoundingClientRect();
    const synthBox = synthEl.getBoundingClientRect();
    const leadPort: SynapticPoint = {
      x: leadBox.right - stageBox.left,
      y: leadBox.top + leadBox.height * 0.5 - stageBox.top,
    };
    const synthPort: SynapticPoint = {
      x: synthBox.left - stageBox.left,
      y: synthBox.top + synthBox.height * 0.5 - stageBox.top,
    };
    const synthCenter: SynapticPoint = {
      x: synthBox.left + synthBox.width * 0.5 - stageBox.left,
      y: synthBox.top + synthBox.height * 0.5 - stageBox.top,
    };

    const dispatchBoxes = new Map<string, FlowDispatchGeometry>();
    for (const w of shownWaves) {
      for (const d of w.dispatches) {
        const el = nodeRefs.current.get(d.dispatchId);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        dispatchBoxes.set(d.dispatchId, {
          left: { x: r.left - stageBox.left, y: r.top + r.height * 0.5 - stageBox.top },
          right: { x: r.right - stageBox.left, y: r.top + r.height * 0.5 - stageBox.top },
          center: { x: r.left + r.width * 0.5 - stageBox.left, y: r.top + r.height * 0.5 - stageBox.top },
        });
      }
    }

    const planBoxes = new Map<string, { readonly left: SynapticPoint }>();
    for (const ex of run.blueprint.executors) {
      const el = nodeRefs.current.get(`plan:${ex.agentKey}`);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      planBoxes.set(ex.agentKey, {
        left: { x: r.left - stageBox.left, y: r.top + r.height * 0.5 - stageBox.top },
      });
    }

    flowSpecRef.current = buildFlowTopologySpec({
      run,
      live,
      artifactsById,
      selectedDispatchId,
      shownWaves,
      leadPort,
      synthPort,
      synthCenter,
      synthSize: { width: synthBox.width, height: synthBox.height },
      dispatchBoxes,
      planBoxes,
      leadActive,
      synthActive,
      synthCompleted,
    });
  }, [artifactsById, leadActive, live, run, selectedDispatchId, shownWaves, synthActive, synthCompleted]);

  useIsomorphicLayoutEffect(() => {
    measureFlowGeometry();
    if (!live || reducedMotion) {
      setStaticRedrawTick((n) => (n + 1) % 1000);
    }
    const stageEl = stageRef.current;
    if (!stageEl || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => {
      measureFlowGeometry();
      if (!live || reducedMotion) {
        setStaticRedrawTick((n) => (n + 1) % 1000);
      }
    });
    observer.observe(stageEl);
    return () => observer.disconnect();
  }, [measureFlowGeometry, flowSignature, live, reducedMotion]);

  const onDrawCanvas2D = useCallback((ctx: CanvasRenderingContext2D, frame: ProceduralCanvasFrame) => {
    const { conduits, nodes, faultLines, harborAlert, convergence } = flowSpecRef.current;
    const nowMs = frame.now;
    const resolvedConduits: SynapticConduitItem[] = conduits.map((c) => {
      if (!c.active || !c.burstId) return c;
      const until = burstUntilRef.current.get(c.burstId) ?? burstUntilRef.current.get("__run__") ?? 0;
      const burstEnergy = computeTelemetryBurstEnergy(nowMs, until, TELEMETRY_BURST_DECAY_MS);
      if (burstEnergy <= 0) return c;
      return { ...c, burstEnergy, pulseTrigger: burstEnergy };
    });

    drawSynapticField2D(ctx, {
      width: frame.width,
      height: frame.height,
      timeSec: frame.elapsedSec,
      conduits: resolvedConduits,
      nodes,
      faultLines: faultLines.length > 0 ? faultLines : undefined,
      harborAlert,
      convergence,
      darkTheme: isDarkThemeActive(),
      reducedMotion: frame.reducedMotion,
      showGrid: true,
      quality: frame.quality,
    });
  }, []);

  const isAnimating = live && !reducedMotion;
  const harborAlert = hasHarborIntegrityAlert(run.harborSummary);
  const activeFaultLines = useMemo(() => extractActiveFaultLines(run), [run]);
  const tamperedCount = run.harborSummary?.tamperedPaths?.length ?? 0;

  return (
    <div
      className="orchestrator-topology-stage relative overflow-hidden rounded-xl border border-line/65 px-3 py-2.5 shadow-[var(--ao-contact)]"
      data-orchestrator-flow="true"
      data-flow-executor-total={participation.totalSelected}
      data-harbor-alert={harborAlert ? "true" : undefined}
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 font-mono text-[9.5px] font-semibold tracking-[0.11em] text-cyber-text uppercase">
            <span
              className={cn(
                "size-1.5 rounded-full",
                live && !reducedMotion
                  ? "orchestrator-pulse-dot bg-cyber"
                  : live
                    ? "bg-cyber"
                    : synthCompleted
                      ? "bg-ok"
                      : run.status === "failed"
                        ? "bg-danger"
                        : "bg-subtle",
              )}
              aria-hidden="true"
            />
            Intelligence Emergence Flow
          </span>
          {harborAlert ? (
            <span
              data-harbor-alert="true"
              className="inline-flex items-center gap-1 rounded-full border border-danger/50 bg-danger-soft px-1.5 py-px font-mono text-[9px] font-semibold text-danger-text"
              title={
                run.harborSummary?.tamperedPaths?.length
                  ? `Tampered paths: ${run.harborSummary.tamperedPaths.slice(0, 6).join(", ")}`
                  : "Host escape or harbor tamper detected"
              }
            >
              <WarningCircleIcon size={10} />
              {run.harborSummary?.hostEscapeDetected
                ? "Host escape"
                : `${tamperedCount} tampered`}
            </span>
          ) : null}
          {activeFaultLines.length > 0 ? (
            <span
              data-fault-lines-count={activeFaultLines.length}
              className="inline-flex items-center gap-1 rounded-full border border-warn-line/55 bg-warn-soft/80 px-1.5 py-px font-mono text-[9px] font-semibold text-warn-text tabular-nums"
              title={activeFaultLines.map((f) => f.claim).slice(0, 3).join(" · ")}
            >
              {activeFaultLines.length} fault line{activeFaultLines.length === 1 ? "" : "s"}
            </span>
          ) : null}
          {participation.totalSelected > 0 ? (
            <span
              data-participation-badge="true"
              className={cn(
                "inline-flex items-center rounded-full px-1.5 py-px font-mono text-[9px] font-medium tabular-nums",
                !hasWaves
                  ? "bg-brand-soft/60 text-brand-text"
                  : participation.standbyExecutors.length === 0
                    ? "bg-ok-soft/65 text-ok-text"
                    : "bg-cyber-soft/70 text-cyber-text",
              )}
              title={
                !hasWaves
                  ? `${participation.totalSelected} selected ensemble agent${participation.totalSelected === 1 ? "" : "s"} armed`
                  : participation.standbyExecutors.length === 0
                    ? `All ${participation.totalSelected} selected ensemble agents participated`
                    : `${participation.participatedCount} of ${participation.totalSelected} dispatched · Standby: ${participation.standbyExecutors.map((e) => e.callsign).join(", ")}`
              }
            >
              {orchestratorParticipationBadgeText(participation)}
            </span>
          ) : null}
        </div>
        <span className="font-mono text-[9.5px] text-subtle tabular-nums">
          {hiddenPriorWaves > 0 ? `+${hiddenPriorWaves} prior wave${hiddenPriorWaves === 1 ? "" : "s"} · ` : ""}
          {hasWaves ? "Click node to inspect" : live ? "Planning synaptic routing…" : "Standby"}
        </span>
      </div>

      <div ref={stageRef} className="relative overflow-x-auto pb-1">
        <ProceduralCanvas
          prefer2D
          active={isAnimating}
          priority={isAnimating ? 1 : (staticRedrawTick % 2) * 0.001}
          label={`Orchestrator intelligence flow for ${run.blueprint.topologyName}`}
          onDrawCanvas2D={onDrawCanvas2D}
          className="pointer-events-none absolute inset-0 size-full"
        />

        {capabilities.tier === "static" ? (
          <svg
            aria-hidden="true"
            viewBox="0 0 820 120"
            preserveAspectRatio="none"
            className="pointer-events-none absolute inset-0 size-full opacity-40"
          >
            <line x1="124" y1="60" x2="696" y2="60" stroke="var(--cyber)" strokeWidth="1.2" strokeDasharray="3 4" />
          </svg>
        ) : null}

        <div
          className="relative z-[1] grid min-w-[540px] items-center gap-7"
          style={{
            gridTemplateColumns: `122px repeat(${waveCols}, minmax(136px, 1fr)) 122px`,
          }}
        >
          {/* Left: Sculpted Silicon-Neural Lead Coordinator Nucleus */}
          <div
            ref={leadRef}
            title={`Orchestrator Lead: ${run.blueprint.orchestrator.displayLabel}`}
            className={cn(
              "relative rounded-xl border bg-raised/95 px-2.5 py-2 shadow-[var(--ao-contact)]",
              leadActive ? "border-brand" : "border-brand-line/70",
            )}
          >
            <span
              aria-hidden="true"
              className="absolute top-1/2 -right-1 size-2 -translate-y-1/2 rounded-full border border-bg-raised bg-brand"
            />
            <div className="flex min-w-0 items-center gap-2">
              <span
                aria-hidden="true"
                className={cn(
                  "size-2 shrink-0 rounded-full bg-brand",
                  leadActive && "shadow-[0_0_6px_color-mix(in_oklch,var(--brand)_70%,transparent)]",
                )}
              />
              <span className="truncate font-mono text-[8.5px] font-bold tracking-[0.06em] text-brand-text uppercase">
                LEAD CORE
              </span>
            </div>
            <div className="mt-0.5 truncate pl-4 font-mono text-[10px] font-semibold text-fg">
              {clipFlowLabel(run.blueprint.orchestrator.displayLabel, 15)}
            </div>
          </div>

          {/* Center Columns: 1..3 Wave Columns or Planning Standby Column */}
          {hasWaves ? (
            shownWaves.map((wave) => (
              <div key={`wave-col-${wave.wave}`} data-wave-kind={wave.kind} className="flex min-w-0 flex-col">
                <div className="mb-1.5 flex items-center justify-center gap-1 text-center font-mono text-[8.5px] font-semibold tracking-[0.06em] text-subtle uppercase tabular-nums">
                  <span>{`WAVE ${wave.wave} · ${wave.kind.toUpperCase()}`}</span>
                  {wave.kind === "restart" ? (
                    <span
                      data-wave-restart="true"
                      className="rounded bg-warn-soft px-1 py-px text-[7.5px] font-bold text-warn-text"
                      title="Clean restart epoch discontinuity"
                    >
                      RESET
                    </span>
                  ) : null}
                </div>
                <div className={cn("flex flex-col", dense ? "gap-1.5" : "gap-2")}>
                  {wave.dispatches.map((dispatch) => {
                    const isSelected = selectedDispatchId === dispatch.dispatchId;
                    const isAbortedStale = Boolean(dispatch.abortedStale);
                    const isEffectiveRunning = live && dispatch.status === "running" && !isAbortedStale;
                    const isQueued = dispatch.status === "queued";
                    const dotColor = dispatchDotColor(dispatch.status, dispatch.mode, isAbortedStale, live);
                    const artifactTag = dispatch.artifactId ? clipFlowLabel(dispatch.artifactId, 7) : null;
                    const modeTag = shortExecutionModeLabel(dispatch.mode);
                    const rightBadge = artifactTag ?? modeTag;
                    const subBudget = waveCols >= 3 ? 18 : waveCols === 2 ? 22 : 28;
                    const statusSubtitle = isAbortedStale
                      ? `${clipFlowLabel(dispatch.displayLabel, Math.max(8, subBudget - 14))} · Aborted stale`
                      : isEffectiveRunning
                        ? `${clipFlowLabel(dispatch.displayLabel, Math.max(8, subBudget - 9))} · Firing…`
                        : isQueued
                          ? `${clipFlowLabel(dispatch.displayLabel, Math.max(8, subBudget - 9))} · Queued`
                          : dispatch.status === "failed"
                            ? `${clipFlowLabel(dispatch.displayLabel, Math.max(8, subBudget - 9))} · Failed`
                            : dispatch.status === "timed_out"
                              ? `${clipFlowLabel(dispatch.displayLabel, Math.max(8, subBudget - 11))} · Timed out`
                              : dispatch.status === "cancelled"
                                ? `${clipFlowLabel(dispatch.displayLabel, Math.max(8, subBudget - 10))} · Stopped`
                                : dispatch.status === "running" && !live
                                  ? `${clipFlowLabel(dispatch.displayLabel, Math.max(8, subBudget - 9))} · Halted`
                                  : dispatch.durationMs !== null
                                    ? `${clipFlowLabel(dispatch.displayLabel, Math.max(8, subBudget - 7))} · ${durationText(dispatch.durationMs)}`
                                    : clipFlowLabel(dispatch.displayLabel, subBudget);
                    const nodeTooltip = [
                      `${dispatch.callsign} (${dispatch.displayLabel})`,
                      dispatch.role,
                      isAbortedStale ? "aborted-stale" : dispatch.status,
                      dispatch.activity ?? dispatch.error ?? null,
                    ]
                      .filter(Boolean)
                      .join(" · ");

                    return (
                      <button
                        key={dispatch.dispatchId}
                        ref={(el) => registerNodeRef(dispatch.dispatchId, el)}
                        type="button"
                        onClick={() => onSelectDispatch(dispatch.dispatchId)}
                        data-flow-dispatch-id={dispatch.dispatchId}
                        data-flow-callsign={dispatch.callsign}
                        data-aborted-stale={isAbortedStale ? "true" : undefined}
                        aria-label={`Inspect ${dispatch.callsign} (${isAbortedStale ? "aborted-stale" : dispatch.status})`}
                        title={nodeTooltip}
                        className={cn(
                          "relative flex min-w-0 cursor-pointer flex-col justify-center rounded-[9px] border px-2.5 text-left shadow-[var(--rim-top)] transition-[border-color,background-color,box-shadow] duration-150",
                          dense ? "py-1" : "py-1.5",
                          dispatchBorderStyle(dispatch.status, isAbortedStale, isSelected, live),
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className="absolute top-1/2 -left-[3.5px] size-[7px] -translate-y-1/2 rounded-full border border-bg-raised"
                          style={{ backgroundColor: dotColor }}
                        />
                        <span
                          aria-hidden="true"
                          className="absolute top-1/2 -right-[3.5px] size-[7px] -translate-y-1/2 rounded-full border border-bg-raised"
                          style={{ backgroundColor: dotColor }}
                        />
                        <div className="flex min-w-0 items-center gap-2">
                          {isAbortedStale ? (
                            <span
                              aria-hidden="true"
                              className="inline-flex size-2.5 shrink-0 items-center justify-center font-mono text-[9px] leading-none font-bold text-warn-text"
                            >
                              ⊘
                            </span>
                          ) : (
                            <span
                              aria-hidden="true"
                              className="size-2 shrink-0 rounded-full"
                              style={{ backgroundColor: dotColor }}
                            />
                          )}
                          <span className="min-w-0 flex-1 truncate font-mono text-[9.5px] font-semibold text-fg">
                            {dispatch.callsign}
                          </span>
                          <span
                            className={cn(
                              "shrink-0 rounded px-1 py-px font-mono text-[8px]",
                              isAbortedStale
                                ? "bg-warn-soft/80 font-bold text-warn-text"
                                : artifactTag
                                  ? "bg-brand-soft/75 font-bold text-brand-text"
                                  : "bg-sunken font-semibold text-muted",
                            )}
                          >
                            {rightBadge}
                          </span>
                        </div>
                        <div
                          className={cn(
                            "mt-0.5 truncate pl-4 font-mono text-[8.3px] font-medium tabular-nums",
                            isEffectiveRunning
                              ? "text-cyber-text"
                              : isAbortedStale
                                ? "text-warn-text"
                                : dispatch.status === "failed" || dispatch.status === "timed_out"
                                  ? "text-danger-text"
                                  : "text-subtle",
                          )}
                        >
                          {statusSubtitle}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          ) : (
            <div className="flex min-w-0 flex-col">
              <div className="mb-1.5 text-center font-mono text-[8.5px] font-semibold tracking-[0.06em] text-subtle uppercase">
                ENSEMBLE SPECIALISTS
              </div>
              <div className={cn("flex flex-col", dense ? "gap-1.5" : "gap-2")}>
                {run.blueprint.executors.map((ex) => {
                  const dotColor = modeColorVar(ex.executionMode);
                  return (
                    <div
                      key={ex.agentKey}
                      ref={(el) => registerNodeRef(`plan:${ex.agentKey}`, el)}
                      data-flow-callsign={ex.callsign}
                      title={`${ex.callsign} (${ex.displayLabel}) · ${ex.role} · ${shortExecutionModeLabel(ex.executionMode)}`}
                      className="relative min-w-0 rounded-[9px] border border-line/75 bg-raised/85 px-2.5 py-1.5 shadow-[var(--rim-top)]"
                    >
                      <span
                        aria-hidden="true"
                        className="absolute top-1/2 -left-[3.5px] size-[7px] -translate-y-1/2 rounded-full border border-bg-raised"
                        style={{ backgroundColor: dotColor }}
                      />
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          aria-hidden="true"
                          className="size-2 shrink-0 rounded-full"
                          style={{ backgroundColor: dotColor }}
                        />
                        <span className="min-w-0 flex-1 truncate font-mono text-[9.5px] font-semibold text-fg">
                          {ex.callsign}
                        </span>
                        <span className="shrink-0 rounded bg-sunken px-1 py-px font-mono text-[8px] font-semibold text-muted">
                          {shortExecutionModeLabel(ex.executionMode)}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate pl-4 font-mono text-[8.3px] text-subtle">
                        {ex.displayLabel}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Right: Sculpted Emergent Synthesis Core */}
          <div
            ref={synthRef}
            title={`Emergent Synthesis (${synthEyebrow})`}
            className={cn(
              "relative rounded-xl border px-2.5 py-2 text-center shadow-[var(--ao-contact)]",
              synthCompleted
                ? "border-ok/75 bg-raised/95"
                : synthActive
                  ? "border-cyber bg-raised/95"
                  : run.status === "failed"
                    ? "border-danger/55 bg-raised/90"
                    : hasUnresolvedConflicts
                      ? "border-warn-line/75 bg-raised/90"
                      : "border-dashed border-line-strong bg-raised/75",
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                "absolute top-1/2 -left-1 size-2 -translate-y-1/2 rounded-full border border-bg-raised",
                synthCompleted
                  ? "bg-ok"
                  : synthActive
                    ? "bg-cyber"
                    : run.status === "failed"
                      ? "bg-danger"
                      : "bg-border-strong",
              )}
            />
            <div
              className={cn(
                "font-mono text-[8.5px] font-bold tracking-[0.06em] uppercase",
                synthCompleted
                  ? "text-ok-text"
                  : synthActive
                    ? "text-cyber-text"
                    : run.status === "failed"
                      ? "text-danger-text"
                      : hasUnresolvedConflicts
                        ? "text-warn-text"
                        : "text-subtle",
              )}
            >
              {synthEyebrow}
            </div>
            <div
              className={cn(
                "mt-0.5 font-mono text-[10px] font-semibold",
                synthCompleted || synthActive ? "text-fg" : "text-muted",
              )}
            >
              {synthLabel}
            </div>
            {run.convergence ? (
              <div
                data-synthesis-convergence="true"
                className="mt-0.5 font-mono text-[9px] font-semibold text-cyber-text tabular-nums"
              >
                {formatTruthfulPct(normalizeConvergenceRatio(run.convergence.score), true)}
              </div>
            ) : null}
            {run.synthesisCoherence ? (
              <div
                data-synthesis-coherence="true"
                className={cn(
                  "mt-0.5 truncate font-mono text-[8px] font-medium",
                  !run.synthesisCoherence.passed
                    ? "text-warn-text"
                    : run.synthesisCoherence.repaired
                      ? "text-cyber-text"
                      : "text-ok-text",
                )}
              >
                {!run.synthesisCoherence.passed
                  ? "Fragmentation"
                  : run.synthesisCoherence.repaired
                    ? "Repaired"
                    : "Coherent"}
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {/* Truthful Earlier-Wave Roster Strip when >3 waves push an earlier participant off the 3-wave SVG window */}
      {hasWaves && priorWaveOnlyExecutors.length > 0 ? (
        <div
          data-prior-wave-roster="true"
          className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-line/45 px-1 pt-2 font-mono text-[10px]"
        >
          <span className="shrink-0 font-semibold tracking-[0.06em] text-ok-text/90 uppercase">
            Participated in earlier wave{hiddenPriorWaves === 1 ? "" : "s"}:
          </span>
          {priorWaveOnlyExecutors.map((ex) => (
            <span
              key={ex.agentKey}
              data-prior-wave-callsign={ex.callsign}
              className="inline-flex items-center gap-1.5 rounded-md border border-ok/35 bg-ok-soft/35 px-2 py-0.5 text-fg/90"
              title={`${ex.callsign} · ${ex.displayLabel} (${ex.role} · ${shortExecutionModeLabel(ex.executionMode)})`}
            >
              <span className="size-1.5 rounded-full bg-ok" aria-hidden="true" />
              <span className="font-semibold text-fg">{ex.callsign}</span>
              <span className="max-w-[140px] truncate text-subtle">{ex.displayLabel}</span>
            </span>
          ))}
        </div>
      ) : null}

      {/* Truthful Standby Roster Strip when selected ensemble peers await upcoming waves */}
      {hasWaves && participation.standbyExecutors.length > 0 ? (
        <div
          data-standby-roster="true"
          className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-line/45 px-1 pt-2 font-mono text-[10px]"
        >
          <span className="shrink-0 font-semibold tracking-[0.06em] text-subtle uppercase">
            {live ? "Standby for later wave:" : "Unscheduled in run:"}
          </span>
          {participation.standbyExecutors.map((ex) => (
            <span
              key={ex.agentKey}
              data-standby-callsign={ex.callsign}
              className="inline-flex items-center gap-1.5 rounded-md border border-dashed border-line-strong/75 bg-raised/65 px-2 py-0.5 text-muted"
              title={`${ex.callsign} · ${ex.displayLabel} (${ex.role} · ${shortExecutionModeLabel(ex.executionMode)})`}
            >
              <span className="font-semibold text-fg/90">{ex.callsign}</span>
              <span className="max-w-[140px] truncate text-subtle">{ex.displayLabel}</span>
              <span className="rounded bg-sunken px-1 text-[9px] text-subtle">
                {shortExecutionModeLabel(ex.executionMode)}
              </span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Live Neural DAG Orchestration card rendered chronologically inside the thread transcript.
 */
export function OrchestratorRunRow(props: { run: OrchestratorRunView; sessionId: string; latest: boolean }) {
  const { run, sessionId } = props;
  const controller = useController();
  const live = orchestratorLive(run);
  const stopping = useApp((s) => Boolean(s.orchestratorStopping[run.runId]));
  const now = useNow(1000, live);

  const [selectedDispatchId, setSelectedDispatchId] = useState<string | null>(null);
  const [wavesCollapsed, setWavesCollapsed] = useState(!live && !props.latest && Boolean(run.synthesis));
  const [synthesisExpanded, setSynthesisExpanded] = useState(props.latest);
  const [changePanelOpen, setChangePanelOpen] = useState(false);
  const injectingChange = useApp((s) => Boolean(s.busy[`orchestrator-change:${run.runId}`]));

  const artifactsById = useMemo(() => {
    const map = new Map<string, OrchestratorArtifactView>();
    for (const a of run.blackboard) map.set(a.artifactId, a);
    return map;
  }, [run.blackboard]);

  const elapsedMs = useMemo(() => {
    const start = run.startedAt ? Date.parse(run.startedAt) : Date.parse(run.createdAt);
    if (!Number.isFinite(start)) return null;
    const end = run.endedAt ? Date.parse(run.endedAt) : live ? now : start;
    return Math.max(0, end - start);
  }, [run.startedAt, run.createdAt, run.endedAt, live, now]);

  const synthesisLines = run.synthesis ? run.synthesis.split("\n").length : 0;
  const synthesisIsLong = synthesisLines > FOLD_SYNTHESIS_LINES;

  const toggleSelect = (dispatchId: string) => {
    setSelectedDispatchId((prev) => {
      const next = prev === dispatchId ? null : dispatchId;
      if (next !== null) {
        setWavesCollapsed(false);
      }
      return next;
    });
  };

  return (
    <section
      className="orchestrator-card enter-up flex flex-col gap-4 rounded-2xl border border-line/85 bg-raised/90 p-5 shadow-card backdrop-blur-md"
      data-orchestrator-status={run.status}
      data-live={live ? "true" : undefined}
      aria-label={`Orchestrator run: ${run.prompt}`}
    >
      {/* Top Telemetry Strip */}
      <header className="flex flex-wrap items-center gap-2.5 border-b border-line/65 pb-3">
        <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] font-semibold tracking-[0.1em] text-brand-text uppercase">
          {live ? (
            <PixelLoader small />
          ) : (
            <TreeStructureIcon size={14} className="text-brand-text" />
          )}
          Orchestrator
        </span>

        <span className="rounded-md border border-cyber/30 bg-cyber-soft/75 px-2 py-0.5 font-mono text-[10.5px] font-medium text-fg/90">
          {run.blueprint.topologyName}
        </span>

        <span className="inline-flex items-center gap-1 rounded-md bg-sunken px-2 py-0.5 text-2xs text-muted">
          <BrainIcon size={11} className="text-brand-text" />
          Lead: <strong className="font-medium text-fg">{run.blueprint.orchestrator.displayLabel}</strong>
        </span>

        <span className="inline-flex items-center gap-1 rounded-md bg-sunken px-2 py-0.5 text-2xs text-muted">
          <CpuIcon size={11} className="text-cyber" />
          {run.blueprint.executors.length} executor{run.blueprint.executors.length === 1 ? "" : "s"}
        </span>

        {run.txnMode ? (
          <span
            className={cn(
              "rounded-md px-2 py-0.5 font-mono text-[10px]",
              run.txnMode === "degraded-in-place"
                ? "bg-warn-soft/80 text-warn-text"
                : "bg-sunken text-muted",
            )}
            title={
              run.txnMode === "degraded-in-place"
                ? "Agents work in the project itself, one after the other."
                : "Agents work in copies of the project, not in the project itself."
            }
          >
            {run.txnMode === "degraded-in-place" ? "In the project" : "In copies"}
          </span>
        ) : null}

        {run.harborSummary ? (
          <span
            data-harbor-alert={hasHarborIntegrityAlert(run.harborSummary) ? "true" : undefined}
            className={cn(
              "inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[10px] font-medium shadow-[var(--rim-top)]",
              hasHarborIntegrityAlert(run.harborSummary)
                ? "border border-danger/50 bg-danger-soft text-danger-text"
                : run.harborSummary.status === "passed"
                  ? "bg-ok-soft text-ok-text"
                  : run.harborSummary.status === "failed"
                    ? "bg-warn-soft text-warn-text"
                    : "bg-sunken text-subtle",
            )}
            title={
              hasHarborIntegrityAlert(run.harborSummary)
                ? [
                    run.harborSummary.hostEscapeDetected ? "Host escape detected" : null,
                    run.harborSummary.tamperedPaths?.length
                      ? `Tampered: ${run.harborSummary.tamperedPaths.slice(0, 6).join(", ")}`
                      : null,
                    run.harborSummary.outputExcerpt?.slice(0, 180) ?? null,
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : (run.harborSummary.outputExcerpt?.slice(0, 240) ?? `Harbor ${run.harborSummary.stage}: ${run.harborSummary.status}`)
            }
          >
            {hasHarborIntegrityAlert(run.harborSummary) ? <WarningCircleIcon size={10} /> : <ShieldCheckIcon size={10} />}
            {run.harborSummary.stage}
            {run.harborSummary.status === "passed"
              ? run.harborSummary.executedTests !== null
                ? ` ${run.harborSummary.passedTests ?? 0}/${run.harborSummary.executedTests}`
                : " pass"
              : ` ${run.harborSummary.status}`}
            {(run.harborSummary.tamperedPaths?.length ?? 0) > 0
              ? ` · ${run.harborSummary.tamperedPaths.length} tampered`
              : run.harborSummary.hostEscapeDetected
                ? " · escape"
                : ""}
          </span>
        ) : null}

        {run.budgetLedger && (run.budgetLedger.maxTotalTokens !== null || run.budgetLedger.maxCostUsd !== null) ? (
          <span
            className={cn(
              "rounded-md px-2 py-0.5 font-mono text-[10px] tabular-nums",
              run.budgetLedger.exceeded ? "bg-warn-soft text-warn-text" : "bg-sunken text-subtle",
            )}
            title={run.budgetLedger.exceededReason ?? "Orchestrator budget ledger"}
          >
            {run.budgetLedger.maxCostUsd !== null
              ? `$${run.budgetLedger.estimatedCostUsd.toFixed(3)}/$${run.budgetLedger.maxCostUsd.toFixed(2)}`
              : `${formatTokens(run.budgetLedger.totalTokens)}/${formatTokens(run.budgetLedger.maxTotalTokens ?? 0)}`}
          </span>
        ) : null}

        <span className="min-w-0 flex-1" />

        <div className="flex items-center gap-2 font-mono text-[11px] tabular-nums">
          <span
            className={cn(
              "font-medium",
              run.status === "failed"
                ? "text-danger-text"
                : live
                  ? "text-cyber-text"
                  : run.status === "completed"
                    ? "text-ok-text"
                    : "text-muted",
            )}
          >
            {stopping ? "Stopping…" : live ? ORCHESTRATOR_PHASE_LABEL[run.phase] : ORCHESTRATOR_STATUS_LABEL[run.status]}
          </span>
          {run.wave > 0 ? (
            <span className="text-subtle">
              · W{live ? run.wave : Math.min(run.wave, run.waves.length || run.wave)}/{run.maxWaves}
            </span>
          ) : null}
          {elapsedMs !== null ? <span className="text-subtle">· {durationText(elapsedMs)}</span> : null}
          {run.usage.totalTokens > 0 ? (
            <span className="text-subtle">· {formatTokens(run.usage.totalTokens)} tok</span>
          ) : null}
        </div>

        {live ? (
          <Menu>
            <MenuTrigger asChild>
              <Button size="sm" variant="ghost" disabled={stopping} className="h-7 gap-1 px-2 text-xs text-danger-text hover:bg-danger-soft">
                <StopCircleIcon size={13} />
                <span>Stop</span>
                <CaretDownIcon size={10} />
              </Button>
            </MenuTrigger>
            <MenuContent align="end" side="bottom" className="w-[260px]">
              {(run.resilience?.effectiveWorkspaceAccess ?? run.config.workspaceAccess) !== "read-only" ? (
                <MenuItem
                  onSelect={() =>
                    void controller.injectOrchestratorChange(run.runId, {
                      kind: "permission",
                      action: "revoke",
                      premiseId: "perm:workspace",
                      summary: "Operator downgraded active run to read-only.",
                      newWorkspaceAccess: "read-only",
                    })
                  }
                >
                  Freeze writes (Read-Only)
                </MenuItem>
              ) : null}
              <MenuItem onSelect={() => setChangePanelOpen((v) => !v)}>
                {changePanelOpen ? "Hide state change panel" : "Inject state change…"}
              </MenuItem>
              <MenuItem onSelect={() => void controller.stopOrchestratorRun(run.runId, true)}>
                Stop &amp; synthesize completed findings
              </MenuItem>
              <MenuItem tone="danger" onSelect={() => void controller.stopOrchestratorRun(run.runId, false)}>
                Stop immediately (no synthesis)
              </MenuItem>
            </MenuContent>
          </Menu>
        ) : run.status === "interrupted" ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void controller.resumeOrchestratorRun(run.runId)}
            className="h-7 gap-1 px-2 text-xs text-brand-text hover:bg-brand-soft"
          >
            <span>Resume</span>
          </Button>
        ) : null}
      </header>

      {/* Mission Prompt */}
      <p className="text-md leading-relaxed font-medium text-fg [overflow-wrap:anywhere]">{run.prompt}</p>

      {/* Optional Quick Live State Change Injection Panel (hidden unless opened from Stop/Control menu) */}
      {live && changePanelOpen ? (
        <OrchestratorLiveChangeComposer
          premises={run.resilience?.premises ?? []}
          currentAccess={run.resilience?.effectiveWorkspaceAccess ?? run.config.workspaceAccess}
          busy={injectingChange}
          onCancel={() => setChangePanelOpen(false)}
          onSubmit={(change) => {
            void controller.injectOrchestratorChange(run.runId, change).then((accepted) => {
              if (accepted) setChangePanelOpen(false);
            });
          }}
        />
      ) : null}

      {/* Triggered Emergent Synergy Badges */}
      {run.synergiesTriggered.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {run.synergiesTriggered.map((tag) => (
            <span
              key={tag}
              className="inline-flex items-center gap-1 rounded-full border border-brand-line/35 bg-brand-soft/55 px-2.5 py-0.5 font-mono text-[10.5px] font-medium text-brand-text"
            >
              <ShieldCheckIcon size={11} />
              {tag}
            </span>
          ))}
        </div>
      ) : null}

      {/* Change-Resilience & State Epoch Telemetry Strip */}
      {run.resilience &&
      (run.resilience.stateEpoch > 1 ||
        run.resilience.activeRegime !== "coordinated-team" ||
        run.resilience.recoveryDecisions.length > 0 ||
        run.resilience.changeEvents.length > 0 ||
        run.resilience.hedgeDriftSuspended) ? (
        <div
          className="flex flex-col gap-1.5 rounded-xl border border-line/70 bg-sunken/45 px-3 py-2 font-mono text-[10.5px] shadow-[var(--ao-contact)]"
          title={run.resilience.regimeRationale}
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span
              className={cn(
                "font-semibold uppercase",
                run.resilience.validUnderLatestState ? "text-ok-text" : "text-warn-text",
              )}
            >
              Epoch E{run.resilience.stateEpoch} · {run.resilience.validUnderLatestState ? "Valid Latest State" : "Needs Repair"}
            </span>
            <span className="text-muted">Regime: {run.resilience.activeRegime}</span>
            <span className="text-subtle">Access: {run.resilience.effectiveWorkspaceAccess}</span>
            {run.resilience.recoveryDecisions.length > 0 ? (
              <span
                data-recovery-count={run.resilience.recoveryDecisions.length}
                className="rounded bg-cyber-soft/75 px-1.5 py-px font-semibold text-cyber-text tabular-nums"
                title={run.resilience.recoveryDecisions
                  .slice(-4)
                  .map((dec) => `E${dec.epoch}: ${dec.action} — ${dec.rationale}`)
                  .join(" | ")}
              >
                Recoveries {run.resilience.recoveryDecisions.length}
              </span>
            ) : null}
            {run.resilience.hedgeDriftSuspended ? (
              <span className="rounded bg-warn-soft/80 px-1.5 py-px font-semibold text-warn-text">Drift-Paused</span>
            ) : null}
            {run.resilience.costBreakdown.survivedViaAltCount > 0 ? (
              <span className="text-ok-text">Alt-Survived {run.resilience.costBreakdown.survivedViaAltCount}</span>
            ) : null}
            {run.resilience.costBreakdown.earlyCutoffCount > 0 ? (
              <span className="text-ok-text">Early-Cutoff {run.resilience.costBreakdown.earlyCutoffCount}</span>
            ) : null}
            {run.resilience.costBreakdown.staleCommitsBlocked + run.resilience.costBreakdown.abortedStaleCalls > 0 ? (
              <span className="text-cyber-text">
                Stale Blocked {run.resilience.costBreakdown.staleCommitsBlocked + run.resilience.costBreakdown.abortedStaleCalls}
              </span>
            ) : null}
            {run.resilience.costBreakdown.duplicateCallsBlocked > 0 ? (
              <span className="text-cyber-text">Dup Blocked {run.resilience.costBreakdown.duplicateCallsBlocked}</span>
            ) : null}
          </div>

          {run.resilience.recoveryDecisions.length > 0 ||
          run.resilience.changeEvents.length > 0 ||
          run.resilience.staleIssues.length > 0 ? (
            <details
              className="border-t border-line/40 pt-1.5 font-sans text-[11px] text-muted"
              data-recovery-decisions="true"
            >
              <summary className="cursor-pointer select-none font-mono text-[10px] font-medium text-subtle transition-colors hover:text-fg">
                {run.resilience.recoveryDecisions.length > 0
                  ? `Recovery decisions (${run.resilience.recoveryDecisions.length})`
                  : `State events (${run.resilience.changeEvents.length})`}
                {run.resilience.staleIssues.length > 0 ? ` · ${run.resilience.staleIssues.length} stale issue${run.resilience.staleIssues.length === 1 ? "" : "s"}` : ""}
              </summary>
              <div className="mt-1.5 flex flex-col gap-1.5">
                {run.resilience.staleIssues.length > 0 ? (
                  <div className="rounded-lg border border-warn-line/45 bg-warn-soft/45 px-2.5 py-1.5 text-[11px] text-warn-text">
                    {run.resilience.staleIssues.slice(0, 4).map((issue, idx) => (
                      <div key={`stale-${idx}`}>{issue}</div>
                    ))}
                  </div>
                ) : null}

                {run.resilience.recoveryDecisions.slice(-8).reverse().map((dec, idx) => (
                  <div
                    key={`dec-${dec.epoch}-${dec.action}-${idx}`}
                    className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-lg border border-line/50 bg-raised/65 px-2.5 py-1.5"
                  >
                    <span className="font-mono text-[10px] font-semibold text-subtle">E{dec.epoch}</span>
                    <span
                      className={cn(
                        "rounded px-1.5 py-px font-mono text-[9.5px] font-semibold uppercase",
                        recoveryActionTone(dec.action),
                      )}
                    >
                      {dec.action}
                    </span>
                    {dec.blastRadius > 0 ? (
                      <span className="font-mono text-[10px] text-subtle">
                        blast {Math.round(dec.blastRadius * 100)}%
                      </span>
                    ) : null}
                    {dec.affectedArtifactIds.length > 0 ? (
                      <span className="font-mono text-[10px] text-warn-text">
                        affected: {dec.affectedArtifactIds.join(", ")}
                      </span>
                    ) : null}
                    {dec.preservedArtifactIds.length > 0 ? (
                      <span className="font-mono text-[10px] text-ok-text">
                        preserved: {dec.preservedArtifactIds.join(", ")}
                      </span>
                    ) : null}
                    <span className="w-full text-[11px] leading-snug text-muted">{dec.rationale}</span>
                  </div>
                ))}

                {run.resilience.changeEvents.length > 0 ? (
                  <div className="flex flex-col gap-1">
                    {run.resilience.recoveryDecisions.length > 0 ? (
                      <span className="font-mono text-[9.5px] font-semibold tracking-wider text-subtle uppercase">
                        State Change Events ({run.resilience.changeEvents.length})
                      </span>
                    ) : null}
                    {run.resilience.changeEvents.slice(-5).reverse().map((ev) => (
                      <div
                        key={ev.eventId}
                        className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-lg border border-line/50 bg-raised/65 px-2.5 py-1.5"
                      >
                        <span className="rounded bg-cyber-soft px-1.5 py-px font-mono text-[9.5px] font-semibold text-cyber-text uppercase">
                          {ev.kind} · {ev.action}
                        </span>
                        <span className="font-mono text-[10px] text-fg">{ev.premiseId}</span>
                        <span className="text-[11px] text-muted">{ev.summary}</span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            </details>
          ) : null}
        </div>
      ) : null}

      {/* Epistemic Convergence Telemetry Strip */}
      {run.convergence && run.blackboard.length > 0 ? (
        <div
          className="flex flex-col gap-2 rounded-xl border border-line/70 bg-sunken/50 px-3 py-2 font-mono text-[10.5px] tabular-nums"
          title={run.convergence.rationale}
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            {(() => {
              const hasConflicts = run.convergence.unresolvedContradictions > 0;
              const displayStatus =
                hasConflicts && run.convergence.status === "converged" ? "contested" : run.convergence.status;
              return (
                <span
                  className={cn(
                    "font-semibold uppercase",
                    displayStatus === "converged" && !hasConflicts
                      ? "text-ok-text"
                      : displayStatus === "diverging" || hasConflicts
                        ? "text-danger-text"
                        : displayStatus === "refining"
                          ? "text-warn-text"
                          : "text-cyber-text",
                  )}
                >
                  Convergence {formatTruthfulPct(normalizeConvergenceRatio(run.convergence.score), true)} · {displayStatus}
                </span>
              );
            })()}
            <span className="text-muted">Verify {formatTruthfulPct(run.convergence.verificationCoverage, true)}</span>
            <span className="text-muted">Agree {formatTruthfulPct(run.convergence.agreementScore, true)}</span>
            <span className="text-muted">Diversity {formatTruthfulPct(run.convergence.diversityScore, true)}</span>
            <span className="text-muted">InfoGain {formatTruthfulPct(run.convergence.marginalGain, true)}</span>
            {run.convergence.certaintyScore !== null ? (
              <span className="text-muted">Certainty {formatTruthfulPct(run.convergence.certaintyScore, true)}</span>
            ) : null}
            {run.convergence.unresolvedContradictions > 0 ? (
              <span className="font-semibold text-danger-text">
                {run.convergence.unresolvedContradictions} contradiction{run.convergence.unresolvedContradictions === 1 ? "" : "s"}
              </span>
            ) : null}
            {run.missionChecklist && run.missionChecklist.length > 0 ? (
              <span className="text-subtle">
                Checklist {run.missionChecklist.filter((m) => m.status === "verified").length}/{run.missionChecklist.length}
              </span>
            ) : null}
            {run.hypotheses && run.hypotheses.length > 0 ? (
              <span className="text-subtle">
                Hypotheses {run.hypotheses.filter((h) => h.status === "corroborated").length}/{run.hypotheses.length}
              </span>
            ) : null}
          </div>
          {(() => {
            const cpStats = summarizeClaimPool(run.claimPool);
            if (
              !cpStats ||
              (cpStats.clusterCount === 0 && cpStats.unsharedCount === 0 && cpStats.openFaultLines === 0 && cpStats.resolvedFaultLines === 0)
            ) {
              return null;
            }
            return (
              <div className="flex flex-wrap items-center gap-2 border-t border-line/40 pt-1.5 text-[10px]">
                <span className="rounded bg-raised px-1.5 py-0.5 text-muted">
                  Clusters {cpStats.clusterCount}
                </span>
                <span className="rounded bg-cyber-soft/60 px-1.5 py-0.5 text-cyber-text">
                  Unshared {cpStats.unsharedCount}
                </span>
                <span
                  className={cn(
                    "rounded px-1.5 py-0.5",
                    cpStats.openFaultLines > 0
                      ? "bg-warn-soft text-warn-text"
                      : "bg-ok-soft/60 text-ok-text",
                  )}
                >
                  {cpStats.openFaultLines > 0 ? `Open Faults ${cpStats.openFaultLines}` : "Faults Resolved"}
                </span>
                <span className="rounded bg-raised px-1.5 py-0.5 text-subtle">
                  Effective Families {cpStats.effectiveIndependentFamilies}
                </span>
              </div>
            );
          })()}
          {((run.missionChecklist && run.missionChecklist.length > 0) || (run.hypotheses && run.hypotheses.length > 0)) ? (
            <div className="flex flex-wrap gap-1.5 border-t border-line/40 pt-1.5 font-sans text-[10.5px]">
              {(run.missionChecklist ?? []).slice(0, 6).map((item) => (
                <span
                  key={item.id}
                  className={cn(
                    "inline-flex items-center gap-1 rounded px-1.5 py-0.5",
                    item.status === "verified"
                      ? "bg-ok-soft/60 text-ok-text"
                      : item.status === "blocked"
                        ? "bg-danger-soft/60 text-danger-text"
                        : item.status === "in-progress"
                          ? "bg-cyber-soft/60 text-cyber-text"
                          : "bg-raised/70 text-muted",
                  )}
                  title={`${item.id}: ${item.label} (${item.status})`}
                >
                  <span className="font-mono text-[9.5px] font-semibold">{item.id}</span>
                  <span className="max-w-[180px] truncate">{item.label}</span>
                </span>
              ))}
              {(run.hypotheses ?? []).slice(0, 4).map((hyp) => (
                <span
                  key={hyp.id}
                  className={cn(
                    "inline-flex items-center gap-1 rounded border px-1.5 py-0.5",
                    hyp.status === "corroborated"
                      ? "border-ok-text/30 bg-ok-soft/30 text-ok-text"
                      : hyp.status === "contested"
                        ? "border-warn-line/50 bg-warn-soft/50 text-warn-text"
                        : hyp.status === "falsified"
                          ? "border-danger/35 bg-danger-soft/40 text-danger-text line-through"
                          : "border-line/60 bg-raised/50 text-muted",
                  )}
                  title={`${hyp.id} (${hyp.status}): ${hyp.statement}`}
                >
                  <span className="font-mono text-[9.5px] font-semibold">{hyp.id}</span>
                  <span className="max-w-[180px] truncate">{hyp.statement}</span>
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Live / Recorded Neural Intelligence Emergence Flow */}
      {run.waves.length > 0 || live ? (
        <OrchestratorLiveFlow
          run={run}
          live={live}
          artifactsById={artifactsById}
          selectedDispatchId={selectedDispatchId}
          onSelectDispatch={toggleSelect}
        />
      ) : null}

      {/* Live / Recorded Multi-Wave DAG */}
      {run.waves.length > 0 ? (
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => setWavesCollapsed((v) => !v)}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-muted transition-colors hover:text-fg"
            >
              {wavesCollapsed ? <CaretRightIcon size={12} /> : <CaretDownIcon size={12} />}
              <span>
                Execution DAG ({run.waves.length} wave{run.waves.length === 1 ? "" : "s"} · {run.blackboard.length} Blackboard artifact{run.blackboard.length === 1 ? "" : "s"})
              </span>
            </button>
            <span className="text-2xs text-subtle">Click any agent node to inspect its artifact</span>
          </div>

          {!wavesCollapsed ? (
            <div className="flex flex-col gap-0">
              {run.waves.map((wave, idx) => {
                const isLatestWave = idx === run.waves.length - 1;
                const hasActiveOrFailed = wave.dispatches.some(
                  (d) => d.status === "running" || d.status === "failed" || d.status === "timed_out",
                );
                return (
                  <Fragment key={wave.wave}>
                    <WaveSection
                      wave={wave}
                      blueprintExecutors={run.blueprint.executors}
                      artifactsById={artifactsById}
                      selectedDispatchId={selectedDispatchId}
                      onSelectDispatch={toggleSelect}
                      defaultCollapsed={run.waves.length > 1 && !isLatestWave && !hasActiveOrFailed}
                      runLive={live}
                    />
                    {idx < run.waves.length - 1 ? (
                      <div className="orch-wave-connector" aria-hidden="true">
                        <span className={cn("orch-wave-beam", live && "live")} />
                      </div>
                    ) : null}
                  </Fragment>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : live ? (
        <div className="flex items-center gap-2.5 rounded-xl border border-line/60 bg-sunken/40 px-4 py-3 text-xs text-muted">
          <PixelLoader small />
          <span>
            {run.blueprint.orchestrator.displayLabel} is analyzing your mission against the compiled {run.blueprint.executors.length}-agent Synergy Blueprint…
          </span>
        </div>
      ) : null}

      {/* Failure / Partial Warning */}
      {run.failure ? (
        <div
          className={cn(
            "flex items-start gap-2 rounded-xl border px-3.5 py-2.5 text-xs",
            run.status === "failed"
              ? "border-danger/35 bg-danger-soft text-danger-text"
              : "border-warn-line/50 bg-warn-soft/70 text-warn-text",
          )}
        >
          <WarningCircleIcon size={14} className="mt-0.5 shrink-0" />
          <span>{run.failure}</span>
        </div>
      ) : null}

      {/* Final Emergent Synthesis */}
      {run.synthesis ? (
        <div className="flex flex-col gap-2.5 border-t border-line/70 pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] font-semibold tracking-[0.09em] text-brand-text uppercase">
              <ShieldCheckIcon size={13} />
              Emergent Synthesis · {run.blueprint.orchestrator.displayLabel}
            </span>
            {run.synthesisCoherence ? (
              <span
                className={cn(
                  "rounded-md px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums shadow-[var(--rim-top)]",
                  !run.synthesisCoherence.passed
                    ? "bg-warn-soft text-warn-text"
                    : run.synthesisCoherence.repaired
                      ? "bg-cyber-soft text-cyber-text"
                      : "bg-ok-soft/75 text-ok-text",
                )}
                title={
                  run.synthesisCoherence.detectedIssues.length > 0
                    ? run.synthesisCoherence.detectedIssues.join(" · ")
                    : `Fragmentation risk ${(run.synthesisCoherence.fragmentationRiskScore * 100).toFixed(0)}%`
                }
              >
                {!run.synthesisCoherence.passed
                  ? "Fragmentation Warning"
                  : run.synthesisCoherence.repaired
                    ? "Repaired"
                    : "Coherent"}{" "}
                · Unshared Recall {Math.round(run.synthesisCoherence.unsharedEvidenceRecall * 100)}%
                {run.synthesisCoherence.fragmentationRiskScore > 0
                  ? ` · Frag ${Math.round(run.synthesisCoherence.fragmentationRiskScore * 100)}%`
                  : ""}
                {run.synthesisCoherence.unresolvedFaultLinesCount > 0
                  ? ` · ${run.synthesisCoherence.unresolvedFaultLinesCount} open fault${run.synthesisCoherence.unresolvedFaultLinesCount === 1 ? "" : "s"}`
                  : ""}
              </span>
            ) : null}
            <div className="flex items-center gap-1.5">
              {run.synthesisPath ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void controller.openFile(sessionId, run.synthesisPath!)}
                >
                  <FileTextIcon size={12} />
                  Open file
                </Button>
              ) : null}
              <CopyButton text={run.synthesis} label="Copy synthesis" />
            </div>
          </div>

          <div className={cn("relative", synthesisIsLong && !synthesisExpanded && "max-h-[420px] overflow-hidden")}>
            <Markdown text={run.synthesis} footnotePrefix={`orch-${run.runId}-`} />
            {synthesisIsLong && !synthesisExpanded ? (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-raised to-transparent"
              />
            ) : null}
          </div>

          {synthesisIsLong ? (
            <div>
              <button
                type="button"
                onClick={() => setSynthesisExpanded((v) => !v)}
                className="rounded-lg px-2 py-1 text-xs font-medium text-brand-text transition-colors hover:bg-brand-soft/60"
              >
                {synthesisExpanded ? "Show less" : `Read full synthesis (${synthesisLines} lines)`}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Post-Run Quick Actions */}
      {!live ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-line/50 pt-3">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              controller.setOrchestratorMode(true);
              controller.prefillComposer(sessionId, run.prompt);
            }}
          >
            Edit &amp; re-orchestrate
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => controller.setOrchestratorStudioOpen(true)}
          >
            Tune ensemble
          </Button>
        </div>
      ) : null}
    </section>
  );
}
