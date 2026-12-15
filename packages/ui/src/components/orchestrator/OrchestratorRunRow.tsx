import { Fragment, useId, useMemo, useState } from "react";
import { useApp, useController, useNow } from "../../app/context.js";
import { durationText } from "../../model/crew.js";
import { formatTokens } from "../../model/format.js";
import { providerBadgeName } from "../../model/models.js";
import {
  ORCHESTRATOR_PHASE_LABEL,
  ORCHESTRATOR_STATUS_LABEL,
  formatDispatchPlacementLabel,
  orchestratorLive,
  orchestratorParticipationBadgeText,
  orderDispatchesByBlueprint,
  shortExecutionModeLabel,
  summarizeClaimPool,
  summarizeRunParticipation,
} from "../../model/orchestrator.js";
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

function DispatchStatusGlyph({ status }: { status: OrchestratorDispatchView["status"] }) {
  switch (status) {
    case "running":
      return <PixelLoader small />;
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
    <div className="mt-2.5 flex flex-col gap-3 rounded-xl border border-cyber/35 bg-sunken/75 p-4 text-xs">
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
}: {
  wave: OrchestratorWaveView;
  blueprintExecutors: readonly OrchestratorRunView["blueprint"]["executors"][number][];
  artifactsById: ReadonlyMap<string, OrchestratorArtifactView>;
  selectedDispatchId: string | null;
  onSelectDispatch: (dispatchId: string) => void;
  defaultCollapsed?: boolean;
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
  const runningCount = orderedDispatches.filter((d) => d.status === "running").length;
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
    <div className="flex flex-col gap-2.5 rounded-xl border border-line/70 bg-sunken/35 p-3">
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
              className={cn(
                "orchestrator-node group flex flex-col gap-2 rounded-xl border p-3 text-left transition-[border-color,background-color,box-shadow] duration-150",
                isSelected
                  ? "border-cyber bg-raised shadow-[var(--shadow-soft)]"
                  : d.status === "running"
                    ? "border-cyber/55 bg-raised/90"
                    : d.status === "failed" || d.status === "timed_out"
                      ? "border-danger/40 bg-danger-soft/35"
                      : "border-line/75 bg-raised/70 hover:border-line-strong hover:bg-raised",
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <DispatchStatusGlyph status={d.status} />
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

function evalHorizontalCubic(sx: number, sy: number, cx: number, ex: number, ey: number, t: number): { x: number; y: number } {
  const u = 1 - t;
  const x = u * u * u * sx + 3 * u * u * t * cx + 3 * u * t * t * cx + t * t * t * ex;
  const y = u * u * u * sy + 3 * u * u * t * sy + 3 * u * t * t * ey + t * t * t * ey;
  return { x, y };
}

function clipFlowLabel(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1).replace(/[-_\s]+$/, "")}…`;
}

function dispatchNodeStroke(status: OrchestratorDispatchView["status"], mode: OrchestratorDispatchView["mode"]): string {
  if (status === "failed" || status === "timed_out") return "var(--danger)";
  if (status === "completed") return "var(--ok)";
  if (status === "running") return "var(--cyber)";
  if (mode === "workspace-write") return "var(--brand)";
  if (mode === "pure-inference") return "var(--ion)";
  if (mode === "visual") return "var(--warn)";
  return "var(--border-strong)";
}

/**
 * Living Neural Intelligence Emergence Flow diagram for OrchestratorRunRow.
 * Visualizes Lead -> Multi-Wave Parallel Specialists -> Artifact Dependencies -> Emergent Synthesis
 * as firing neurons, synaptic conduits, and micro-transistor switching gates. Clicking any node
 * inspects its artifact.
 */
function OrchestratorLiveFlow({
  run,
  live,
  selectedDispatchId,
  onSelectDispatch,
}: {
  run: OrchestratorRunView;
  live: boolean;
  selectedDispatchId: string | null;
  onSelectDispatch: (dispatchId: string) => void;
}) {
  const rawUid = useId();
  const uid = rawUid.replace(/[^a-zA-Z0-9_-]/g, "") || "flow";
  const glowId = `orch-live-glow-${uid}`;
  const liveGradId = `orch-live-grad-${uid}`;
  const doneGradId = `orch-done-grad-${uid}`;
  const synthGradId = `orch-synth-grad-${uid}`;
  const leadAuraId = `orch-lead-aura-${uid}`;
  const synthAuraId = `orch-synth-aura-${uid}`;
  const liveNodeFillId = `orch-live-node-${uid}`;
  const gridPatId = `orch-grid-pat-${uid}`;

  // Show up to the latest 3 non-empty dispatch waves in the visual canvas, rendering ALL dispatches
  // in user roster order (never capped at 4, and never letting an empty planning/synthesis wave sever conduits).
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

  const svgW = 820;
  const dense = maxNodesInWave >= 6;
  const rowPitch = dense ? 38 : 44;
  const topPad = 32;
  const botPad = 20;
  const svgH = Math.max(132, topPad + botPad + maxNodesInWave * rowPitch);
  const midY = svgH / 2;

  const leadX = 68;
  const leadW = 120;
  const synthX = svgW - 68;
  const synthW = 120;

  type PlacedDispatch = {
    dispatch: OrchestratorDispatchView;
    waveIdx: number;
    x: number;
    y: number;
  };

  const waveCols = hasWaves ? shownWaves.length : 1;
  const nodeW = waveCols >= 3 ? 142 : waveCols === 2 ? 168 : 204;
  const nodeH = dense ? 32 : 36;
  const edgeGap = waveCols >= 3 ? 36 : 52;
  const stageLeft = leadX + leadW / 2 + edgeGap + nodeW / 2;
  const stageRight = synthX - synthW / 2 - edgeGap - nodeW / 2;

  const colX = (idx: number): number => {
    if (waveCols <= 1) return (stageLeft + stageRight) / 2;
    const step = (stageRight - stageLeft) / (waveCols - 1);
    return stageLeft + idx * step;
  };

  const placedByWave: PlacedDispatch[][] = [];
  const placedByArtifact = new Map<string, PlacedDispatch>();

  if (hasWaves) {
    shownWaves.forEach((wave, wIdx) => {
      const x = colX(wIdx);
      const visible = wave.dispatches;
      const n = visible.length;
      const totalH = Math.max(0, (n - 1) * rowPitch);
      const startY = midY - totalH / 2;
      const colItems: PlacedDispatch[] = visible.map((d, dIdx) => ({
        dispatch: d,
        waveIdx: wIdx,
        x,
        y: startY + dIdx * rowPitch,
      }));
      placedByWave.push(colItems);
      for (const item of colItems) {
        if (item.dispatch.artifactId) {
          placedByArtifact.set(item.dispatch.artifactId, item);
        }
      }
    });
  }

  const synthActive = live && run.phase === "synthesizing";
  const synthDone = Boolean(run.synthesis) || run.status === "completed";
  const synthLabel = synthDone ? "Synthesis" : synthActive ? "Synthesizing…" : "Synthesis";

  type FlowEdge = {
    key: string;
    d: string;
    midX: number;
    midY: number;
    showVia: boolean;
    state: "live" | "done" | "fail" | "queued" | "idle" | "verify" | "ambient";
    modeStroke?: string;
    delay: number;
    highlighted?: boolean;
  };
  const edges: FlowEdge[] = [];
  const hasOutgoingEdge = new Set<string>();
  const placedVias: Array<{ x: number; y: number }> = [];

  const placeNonCollidingVia = (
    sx: number,
    sy: number,
    cx: number,
    ex: number,
    ey: number,
    wantsVia: boolean,
  ): { x: number; y: number; showVia: boolean } => {
    const fallback = evalHorizontalCubic(sx, sy, cx, ex, ey, 0.5);
    if (!wantsVia) {
      return { x: fallback.x, y: fallback.y, showVia: false };
    }
    const candidates = [0.5, 0.34, 0.66, 0.25, 0.75];
    for (const t of candidates) {
      const pt = evalHorizontalCubic(sx, sy, cx, ex, ey, t);
      const collides = placedVias.some((p) => Math.hypot(p.x - pt.x, p.y - pt.y) < 11);
      if (!collides) {
        placedVias.push(pt);
        return { x: pt.x, y: pt.y, showVia: true };
      }
    }
    // Dense bundle already has nearby switching vias; omit redundant overlap
    return { x: fallback.x, y: fallback.y, showVia: false };
  };

  if (hasWaves) {
    const firstCol = placedByWave[0] ?? [];
    firstCol.forEach((item, idx) => {
      const sx = leadX + leadW / 2;
      const ex = item.x - nodeW / 2;
      const cx = (sx + ex) / 2;
      const st = item.dispatch.status;
      const edgeState: FlowEdge["state"] =
        st === "running"
          ? "live"
          : st === "completed"
            ? "done"
            : st === "failed" || st === "timed_out"
              ? "fail"
              : st === "queued"
                ? "queued"
                : "idle";
      const via = placeNonCollidingVia(sx, midY, cx, ex, item.y, edgeState === "live");
      edges.push({
        key: `lead-${item.dispatch.dispatchId}`,
        d: `M ${sx} ${midY} C ${cx} ${midY}, ${cx} ${item.y}, ${ex} ${item.y}`,
        midX: via.x,
        midY: via.y,
        showVia: via.showVia,
        state: edgeState,
        modeStroke: dispatchNodeStroke("queued", item.dispatch.mode),
        delay: idx * 0.34,
        highlighted: selectedDispatchId === item.dispatch.dispatchId,
      });
    });

    for (let wIdx = 1; wIdx < placedByWave.length; wIdx++) {
      const prevCol = placedByWave[wIdx - 1] ?? [];
      const curCol = placedByWave[wIdx] ?? [];
      curCol.forEach((target, idx) => {
        const depSources = target.dispatch.dependsOnArtifacts
          .map((id) => placedByArtifact.get(id))
          .filter((p): p is PlacedDispatch => Boolean(p && p.waveIdx < wIdx));
        const fallbackSources =
          prevCol.length === 0
            ? []
            : curCol.length === 1
              ? prevCol.slice(0, 2)
              : (() => {
                  const sameAgent = prevCol.find(
                    (p) =>
                      (target.dispatch.agentKey && p.dispatch.agentKey === target.dispatch.agentKey) ||
                      p.dispatch.callsign === target.dispatch.callsign,
                  );
                  return [sameAgent ?? prevCol[idx % prevCol.length]!];
                })();
        const sources = depSources.length > 0 ? depSources : fallbackSources;
        sources.forEach((src, sIdx) => {
          hasOutgoingEdge.add(src.dispatch.dispatchId);
          const sx = src.x + nodeW / 2;
          const ex = target.x - nodeW / 2;
          const cx = (sx + ex) / 2;
          const isVerify = Boolean(target.dispatch.verifyArtifactId) || shownWaves[wIdx]?.kind === "verify";
          const st = target.dispatch.status;
          const edgeState: FlowEdge["state"] =
            st === "running"
              ? isVerify
                ? "verify"
                : "live"
              : st === "completed"
                ? isVerify
                  ? "verify"
                  : "done"
                : st === "failed" || st === "timed_out"
                  ? "fail"
                  : st === "queued"
                    ? "queued"
                    : "idle";
          const via = placeNonCollidingVia(sx, src.y, cx, ex, target.y, edgeState === "live" || edgeState === "verify");
          edges.push({
            key: `w-${src.dispatch.dispatchId}-${target.dispatch.dispatchId}`,
            d: `M ${sx} ${src.y} C ${cx} ${src.y}, ${cx} ${target.y}, ${ex} ${target.y}`,
            midX: via.x,
            midY: via.y,
            showVia: via.showVia,
            state: edgeState,
            modeStroke: dispatchNodeStroke("queued", target.dispatch.mode),
            delay: (idx + sIdx) * 0.28,
            highlighted:
              selectedDispatchId === src.dispatch.dispatchId || selectedDispatchId === target.dispatch.dispatchId,
          });
        });
      });

      // Route unreferenced completed specialist artifacts gently forward so no completed node looks orphaned
      prevCol.forEach((src, pIdx) => {
        if (hasOutgoingEdge.has(src.dispatch.dispatchId) || src.dispatch.status !== "completed" || curCol.length === 0) {
          return;
        }
        const target = curCol[Math.min(pIdx, curCol.length - 1)]!;
        hasOutgoingEdge.add(src.dispatch.dispatchId);
        const sx = src.x + nodeW / 2;
        const ex = target.x - nodeW / 2;
        const cx = (sx + ex) / 2;
        const edgeState: FlowEdge["state"] = target.dispatch.status === "running" ? "live" : "ambient";
        const via = placeNonCollidingVia(sx, src.y, cx, ex, target.y, edgeState === "live");
        edges.push({
          key: `bb-${src.dispatch.dispatchId}-${target.dispatch.dispatchId}`,
          d: `M ${sx} ${src.y} C ${cx} ${src.y}, ${cx} ${target.y}, ${ex} ${target.y}`,
          midX: via.x,
          midY: via.y,
          showVia: via.showVia,
          state: edgeState,
          delay: (pIdx + 1) * 0.34,
          highlighted:
            selectedDispatchId === src.dispatch.dispatchId || selectedDispatchId === target.dispatch.dispatchId,
        });
      });
    }

    const lastCol = placedByWave[placedByWave.length - 1] ?? [];
    lastCol.forEach((item, idx) => {
      const sx = item.x + nodeW / 2;
      const ex = synthX - synthW / 2;
      const cx = (sx + ex) / 2;
      const st = item.dispatch.status;
      const edgeState: FlowEdge["state"] = synthActive
        ? "live"
        : synthDone && st === "completed"
          ? "done"
          : st === "completed" && live
            ? "live"
            : "idle";
      const via = placeNonCollidingVia(sx, item.y, cx, ex, midY, edgeState === "live");
      edges.push({
        key: `synth-${item.dispatch.dispatchId}`,
        d: `M ${sx} ${item.y} C ${cx} ${item.y}, ${cx} ${midY}, ${ex} ${midY}`,
        midX: via.x,
        midY: via.y,
        showVia: via.showVia,
        state: edgeState,
        delay: idx * 0.32,
        highlighted: selectedDispatchId === item.dispatch.dispatchId,
      });
    });
  } else {
    // Planning stage: Lead radiating exploratory synaptic streams to ALL selected ensemble specialists
    const standbyExecs = run.blueprint.executors;
    const n = Math.max(1, standbyExecs.length);
    const totalH = Math.max(0, (n - 1) * rowPitch);
    const startY = midY - totalH / 2;
    const centerX = colX(0);
    standbyExecs.forEach((exObj, idx) => {
      const y = startY + idx * rowPitch;
      const sx = leadX + leadW / 2;
      const ex = centerX - nodeW / 2;
      const cx = (sx + ex) / 2;
      const edgeState: FlowEdge["state"] = live ? "live" : "idle";
      const via = placeNonCollidingVia(sx, midY, cx, ex, y, edgeState === "live");
      edges.push({
        key: `plan-${exObj.agentKey}`,
        d: `M ${sx} ${midY} C ${cx} ${midY}, ${cx} ${y}, ${ex} ${y}`,
        midX: via.x,
        midY: via.y,
        showVia: via.showVia,
        state: edgeState,
        delay: idx * 0.34,
      });
      const sx2 = centerX + nodeW / 2;
      const ex2 = synthX - synthW / 2;
      const cx2 = (sx2 + ex2) / 2;
      edges.push({
        key: `plan-synth-${exObj.agentKey}`,
        d: `M ${sx2} ${y} C ${cx2} ${y}, ${cx2} ${midY}, ${ex2} ${midY}`,
        midX: cx2,
        midY: (y + midY) / 2,
        showVia: false,
        state: "idle",
        delay: idx * 0.34,
      });
    });
  }

  return (
    <div
      className="orchestrator-topology-stage relative overflow-hidden rounded-xl border border-line/65 px-3 py-2.5"
      data-orchestrator-flow="true"
      data-flow-executor-total={participation.totalSelected}
    >
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 font-mono text-[9.5px] font-semibold tracking-[0.11em] text-cyber-text uppercase">
            <span
              className={cn(
                "size-1.5 rounded-full",
                live ? "orchestrator-pulse-dot bg-cyber" : synthDone ? "bg-ok" : "bg-subtle",
              )}
              aria-hidden="true"
            />
            Intelligence Emergence Flow
          </span>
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
        <span className="font-mono text-[9.5px] text-subtle">
          {hiddenPriorWaves > 0 ? `+${hiddenPriorWaves} prior wave${hiddenPriorWaves === 1 ? "" : "s"} · ` : ""}
          {hasWaves ? "Click node to inspect" : live ? "Planning synaptic routing…" : "Standby"}
        </span>
      </div>

      <svg
        viewBox={`0 0 ${svgW} ${svgH}`}
        fill="none"
        className="block h-auto w-full select-none"
        style={{ maxHeight: `${Math.min(680, Math.max(256, svgH + 16))}px` }}
        role="img"
        aria-label={`Orchestrator intelligence flow for ${run.blueprint.topologyName}`}
      >
        <defs>
          <pattern id={gridPatId} width="18" height="18" patternUnits="userSpaceOnUse">
            <circle cx="9" cy="9" r="0.7" fill="var(--cyber)" opacity="0.14" />
          </pattern>
          <filter id={glowId} x="-35%" y="-35%" width="170%" height="170%">
            <feGaussianBlur stdDeviation="2.3" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
          <linearGradient id={liveGradId} x1="0" y1="0" x2={svgW} y2="0" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--brand)" />
            <stop offset="52%" stopColor="var(--cyber)" />
            <stop offset="100%" stopColor="var(--orbit-crest)" />
          </linearGradient>
          <linearGradient id={doneGradId} x1="0" y1="0" x2={svgW} y2="0" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--brand)" stopOpacity="0.82" />
            <stop offset="100%" stopColor="var(--ok)" stopOpacity="0.95" />
          </linearGradient>
          <linearGradient id={synthGradId} x1="0" y1="0" x2={svgW} y2="0" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--cyber)" />
            <stop offset="55%" stopColor="var(--ok)" />
            <stop offset="100%" stopColor="var(--brand-text)" />
          </linearGradient>
          <radialGradient id={leadAuraId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--brand)" stopOpacity="0.26" />
            <stop offset="60%" stopColor="var(--cyber)" stopOpacity="0.08" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={synthAuraId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor={synthDone ? "var(--ok)" : "var(--cyber)"} stopOpacity="0.28" />
            <stop offset="60%" stopColor="var(--brand)" stopOpacity="0.08" />
            <stop offset="100%" stopColor="var(--cyber)" stopOpacity="0" />
          </radialGradient>
          <linearGradient id={liveNodeFillId} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="var(--brand)" stopOpacity="0.14" />
            <stop offset="100%" stopColor="var(--cyber)" stopOpacity="0.09" />
          </linearGradient>
        </defs>

        {/* Subtle silicon-die micro-substrate */}
        <rect x="0" y="0" width={svgW} height={svgH} fill={`url(#${gridPatId})`} opacity="0.7" />

        {/* Ambient intelligence aura fields around Lead & Emergence nuclei */}
        <ellipse cx={leadX} cy={midY} rx={leadW * 0.72} ry={36} fill={`url(#${leadAuraId})`} className={live ? "orch-nucleus-halo" : undefined} />
        {synthActive || synthDone ? (
          <ellipse cx={synthX} cy={midY} rx={synthW * 0.74} ry={36} fill={`url(#${synthAuraId})`} className={synthActive ? "orch-nucleus-halo" : undefined} />
        ) : null}

        {/* Wave column headers */}
        {hasWaves ? (
          shownWaves.map((wave, wIdx) => (
            <text
              key={`hdr-${wave.wave}`}
              x={colX(wIdx)}
              y={16}
              textAnchor="middle"
              fill="var(--fg-subtle)"
              fontSize="8.8"
              fontWeight="600"
              letterSpacing="0.06em"
              fontFamily="var(--font-mono)"
            >
              {`WAVE ${wave.wave} · ${wave.kind.toUpperCase()}`}
            </text>
          ))
        ) : (
          <text
            x={colX(0)}
            y={16}
            textAnchor="middle"
            fill="var(--fg-subtle)"
            fontSize="8.8"
            fontWeight="600"
            letterSpacing="0.06em"
            fontFamily="var(--font-mono)"
          >
            ENSEMBLE SPECIALISTS
          </text>
        )}

        {/* Synaptic-Transistor Conduits & Firing Action-Potential Photons */}
        {edges.map((edge) => {
          const isLiveEdge = edge.state === "live";
          const isVerifyEdge = edge.state === "verify";
          const isEnergized = isLiveEdge || (isVerifyEdge && live);
          const isAmbient = edge.state === "ambient";
          const isQueued = edge.state === "queued";
          const stroke =
            edge.state === "fail"
              ? "var(--danger)"
              : isVerifyEdge
                ? `url(#${synthGradId})`
                : isLiveEdge
                  ? `url(#${liveGradId})`
                  : edge.state === "done" || isAmbient
                    ? `url(#${doneGradId})`
                    : isQueued
                      ? (edge.modeStroke ?? "var(--fg-subtle)")
                      : "var(--fg-subtle)";

          return (
            <g key={edge.key} data-edge-state={edge.state}>
              {isEnergized || edge.state === "done" || isVerifyEdge || edge.highlighted ? (
                <path
                  d={edge.d}
                  stroke={stroke}
                  strokeWidth={edge.highlighted ? 6.2 : isEnergized ? 5.2 : 3.2}
                  strokeOpacity={edge.highlighted ? 0.24 : isEnergized ? 0.17 : 0.1}
                  strokeLinecap="round"
                />
              ) : null}
              <path
                d={edge.d}
                stroke={stroke}
                strokeWidth={edge.highlighted ? 1.85 : isEnergized ? 1.45 : isQueued ? 1.25 : 1.15}
                strokeOpacity={
                  edge.highlighted
                    ? 0.96
                    : isQueued
                      ? 0.54
                      : edge.state === "idle"
                        ? 0.42
                        : isAmbient
                          ? 0.44
                          : isEnergized
                            ? 0.78
                            : 0.68
                }
                strokeDasharray={isQueued ? "4 4" : edge.state === "idle" || isAmbient ? "3 4" : undefined}
                strokeLinecap="round"
              />
              {isEnergized ? (
                <>
                  <path
                    d={edge.d}
                    stroke={stroke}
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    className="orch-elec-stream"
                  />
                  {/* Non-colliding micro-transistor switching via along cubic Bezier */}
                  {edge.showVia ? (
                    <rect
                      x={edge.midX - 2.3}
                      y={edge.midY - 2.3}
                      width="4.6"
                      height="4.6"
                      rx="0.9"
                      transform={`rotate(45 ${edge.midX} ${edge.midY})`}
                      fill="var(--bg-raised)"
                      stroke={isVerifyEdge ? "var(--ok)" : "var(--cyber)"}
                      strokeWidth="1"
                      className="orch-transistor-via"
                    />
                  ) : null}
                  {/* Primary blazing action-potential photon */}
                  <circle r="2.7" fill="var(--photon-core)" stroke="var(--cyber)" strokeWidth="0.9" opacity="0" filter={`url(#${glowId})`} className="orch-photon-packet">
                    <animateMotion dur="1.62s" begin={`${edge.delay.toFixed(2)}s`} repeatCount="indefinite" path={edge.d} />
                    <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.1;0.88;1" dur="1.62s" begin={`${edge.delay.toFixed(2)}s`} repeatCount="indefinite" />
                  </circle>
                  {/* Trailing synaptic echo photon */}
                  <circle r="1.65" fill={isVerifyEdge ? "var(--ok)" : "var(--cyber-text)"} opacity="0" className="orch-photon-packet">
                    <animateMotion dur="1.62s" begin={`${(edge.delay + 0.36).toFixed(2)}s`} repeatCount="indefinite" path={edge.d} />
                    <animate attributeName="opacity" values="0;0.86;0.86;0" keyTimes="0;0.12;0.88;1" dur="1.62s" begin={`${(edge.delay + 0.36).toFixed(2)}s`} repeatCount="indefinite" />
                  </circle>
                </>
              ) : (edge.state === "done" || isVerifyEdge || isAmbient) && live ? (
                <>
                  {isVerifyEdge && edge.showVia ? (
                    <rect
                      x={edge.midX - 2}
                      y={edge.midY - 2}
                      width="4"
                      height="4"
                      rx="0.8"
                      transform={`rotate(45 ${edge.midX} ${edge.midY})`}
                      fill="var(--bg-raised)"
                      stroke="var(--ok)"
                      strokeWidth="0.95"
                    />
                  ) : null}
                  <circle r="1.7" fill="var(--ok)" opacity="0" className="orch-photon-packet">
                    <animateMotion dur="3.0s" begin={`${edge.delay.toFixed(2)}s`} repeatCount="indefinite" path={edge.d} />
                    <animate attributeName="opacity" values="0;0.82;0.82;0" keyTimes="0;0.12;0.88;1" dur="3.0s" begin={`${edge.delay.toFixed(2)}s`} repeatCount="indefinite" />
                  </circle>
                </>
              ) : isVerifyEdge && edge.showVia ? (
                <rect
                  x={edge.midX - 2}
                  y={edge.midY - 2}
                  width="4"
                  height="4"
                  rx="0.8"
                  transform={`rotate(45 ${edge.midX} ${edge.midY})`}
                  fill="var(--bg-raised)"
                  stroke="var(--ok)"
                  strokeWidth="0.95"
                />
              ) : null}
            </g>
          );
        })}

        {/* Left: Sculpted Silicon-Neural Lead Coordinator Nucleus */}
        <g transform={`translate(${leadX}, ${midY})`}>
          {live ? (
            <rect
              x={-leadW / 2 - 3}
              y={-23}
              width={leadW + 6}
              height={46}
              rx={13}
              stroke="var(--brand)"
              strokeOpacity="0.38"
              strokeWidth="1.25"
              className="orch-nucleus-halo"
            />
          ) : null}
          {/* Symmetrical top & bottom silicon die micro-pins */}
          <line x1={-16} y1={-22.5} x2={-16} y2={-19.5} stroke="var(--brand)" strokeOpacity="0.48" strokeWidth="1.2" strokeLinecap="round" />
          <line x1={0} y1={-22.5} x2={0} y2={-19.5} stroke="var(--cyber)" strokeOpacity="0.48" strokeWidth="1.2" strokeLinecap="round" />
          <line x1={16} y1={-22.5} x2={16} y2={-19.5} stroke="var(--brand)" strokeOpacity="0.48" strokeWidth="1.2" strokeLinecap="round" />
          <line x1={-16} y1={19.5} x2={-16} y2={22.5} stroke="var(--brand)" strokeOpacity="0.48" strokeWidth="1.2" strokeLinecap="round" />
          <line x1={0} y1={19.5} x2={0} y2={22.5} stroke="var(--cyber)" strokeOpacity="0.48" strokeWidth="1.2" strokeLinecap="round" />
          <line x1={16} y1={19.5} x2={16} y2={22.5} stroke="var(--brand)" strokeOpacity="0.48" strokeWidth="1.2" strokeLinecap="round" />
          <rect
            x={-leadW / 2}
            y={-20}
            width={leadW}
            height={40}
            rx={10}
            fill="var(--bg-raised)"
            stroke="var(--brand)"
            strokeWidth="1.45"
          />
          <circle cx={-leadW / 2 + 12} cy={-6} r={2.6} fill="var(--brand)" filter={live ? `url(#${glowId})` : undefined} className={live ? "orch-spark-node" : undefined} />
          <text x={-leadW / 2 + 20} y={-3} fill="var(--brand-text)" fontSize="8.5" fontWeight="700" letterSpacing="0.06em" fontFamily="var(--font-mono)">
            LEAD CORE
          </text>
          <text x={-leadW / 2 + 11} y={11.5} fill="var(--fg)" fontSize="10" fontWeight="600" fontFamily="var(--font-mono)">
            {clipFlowLabel(run.blueprint.orchestrator.displayLabel, 15)}
          </text>
          <circle cx={leadW / 2} cy={0} r={2.9} fill="var(--brand)" stroke="var(--bg-raised)" strokeWidth="0.8" filter={live ? `url(#${glowId})` : undefined} />
        </g>

        {/* Center Columns: Two-Line Zero-Collision Specialist Nodes */}
        {hasWaves ? (
          placedByWave.flat().map(({ dispatch, x, y }) => {
            const stroke = dispatchNodeStroke(dispatch.status, dispatch.mode);
            const modeAccent = dispatchNodeStroke("queued", dispatch.mode);
            const isSelected = selectedDispatchId === dispatch.dispatchId;
            const isRunning = dispatch.status === "running";
            const isQueued = dispatch.status === "queued";
            const artifactTag = dispatch.artifactId ? clipFlowLabel(dispatch.artifactId, 7) : null;
            const modeTag = shortExecutionModeLabel(dispatch.mode);
            const rightBadge = artifactTag ?? modeTag;
            const totalTopBudget = waveCols >= 3 ? 17 : waveCols === 2 ? 21 : 25;
            const callsignBudget = Math.max(7, totalTopBudget - rightBadge.length - 2);
            const subBudget = waveCols >= 3 ? 19 : waveCols === 2 ? 23 : 29;
            const statusSubtitle = isRunning
              ? `${clipFlowLabel(dispatch.displayLabel, Math.max(8, subBudget - 9))} · Firing…`
              : isQueued
                ? `${clipFlowLabel(dispatch.displayLabel, Math.max(8, subBudget - 9))} · Queued`
                : dispatch.status === "failed"
                  ? `${clipFlowLabel(dispatch.displayLabel, Math.max(8, subBudget - 9))} · Failed`
                  : dispatch.status === "timed_out"
                    ? `${clipFlowLabel(dispatch.displayLabel, Math.max(8, subBudget - 11))} · Timed out`
                    : dispatch.status === "cancelled"
                      ? `${clipFlowLabel(dispatch.displayLabel, Math.max(8, subBudget - 10))} · Stopped`
                      : dispatch.durationMs !== null
                        ? `${clipFlowLabel(dispatch.displayLabel, Math.max(8, subBudget - 7))} · ${durationText(dispatch.durationMs)}`
                        : clipFlowLabel(dispatch.displayLabel, subBudget);
            const dotY = dense ? -5 : -5.5;
            const topTextY = dense ? -2 : -2.5;
            const botTextY = dense ? 9.5 : 10.5;
            const nodeTooltip = [
              `${dispatch.callsign} (${dispatch.displayLabel})`,
              dispatch.role,
              dispatch.status,
              dispatch.activity ?? dispatch.error ?? null,
            ]
              .filter(Boolean)
              .join(" · ");

            return (
              <g
                key={dispatch.dispatchId}
                transform={`translate(${x}, ${y})`}
                onClick={() => onSelectDispatch(dispatch.dispatchId)}
                className="cursor-pointer"
                role="button"
                tabIndex={0}
                data-flow-dispatch-id={dispatch.dispatchId}
                data-flow-callsign={dispatch.callsign}
                aria-label={`Inspect ${dispatch.callsign} (${dispatch.status})`}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectDispatch(dispatch.dispatchId);
                  }
                }}
              >
                <title>{nodeTooltip}</title>
                {isRunning || isSelected ? (
                  <rect
                    x={-nodeW / 2 - 2.5}
                    y={-nodeH / 2 - 2.5}
                    width={nodeW + 5}
                    height={nodeH + 5}
                    rx={11}
                    stroke={stroke}
                    strokeOpacity={isSelected ? "0.75" : "0.42"}
                    strokeWidth="1.2"
                    className={isRunning ? "orch-nucleus-halo" : undefined}
                  />
                ) : null}
                <rect
                  x={-nodeW / 2}
                  y={-nodeH / 2}
                  width={nodeW}
                  height={nodeH}
                  rx={9}
                  fill="var(--bg-raised)"
                  stroke={stroke}
                  strokeWidth={isSelected ? "1.65" : "1.25"}
                  strokeOpacity={isQueued ? "0.78" : "0.94"}
                />
                {isRunning ? (
                  <rect
                    x={-nodeW / 2 + 1}
                    y={-nodeH / 2 + 1}
                    width={nodeW - 2}
                    height={nodeH - 2}
                    rx={8}
                    fill={`url(#${liveNodeFillId})`}
                  />
                ) : null}
                {/* Docked input & output synaptic terminals */}
                <circle cx={-nodeW / 2} cy={0} r={2.2} fill={stroke} stroke="var(--bg-raised)" strokeWidth="0.6" opacity="0.92" />
                <circle cx={nodeW / 2} cy={0} r={2.2} fill={stroke} stroke="var(--bg-raised)" strokeWidth="0.6" opacity={dispatch.status === "completed" || isRunning ? "0.92" : "0.62"} />

                {/* Top row: status beacon + callsign left, artifact tag (or execution mode) cleanly right-aligned */}
                <circle
                  cx={-nodeW / 2 + 11}
                  cy={dotY}
                  r={2.4}
                  fill={stroke}
                  filter={isRunning ? `url(#${glowId})` : undefined}
                  className={isRunning ? "orch-spark-node" : undefined}
                />
                <text
                  x={-nodeW / 2 + 19}
                  y={topTextY}
                  fill="var(--fg)"
                  fontSize={dense ? "9" : "9.5"}
                  fontWeight="600"
                  fontFamily="var(--font-mono)"
                >
                  {clipFlowLabel(dispatch.callsign, callsignBudget)}
                </text>
                <text
                  x={nodeW / 2 - 8}
                  y={topTextY}
                  textAnchor="end"
                  fill={artifactTag ? "var(--brand-text)" : modeAccent}
                  fontSize={artifactTag ? "8.2" : "8"}
                  fontWeight={artifactTag ? "700" : "600"}
                  fontFamily="var(--font-mono)"
                >
                  {rightBadge}
                </text>

                {/* Bottom row: calm model / status readout */}
                <text
                  x={-nodeW / 2 + 11}
                  y={botTextY}
                  fill={isRunning ? "var(--cyber-text)" : dispatch.status === "failed" || dispatch.status === "timed_out" ? "var(--danger-text)" : "var(--fg-subtle)"}
                  fontSize={dense ? "8" : "8.3"}
                  fontWeight="500"
                  fontFamily="var(--font-mono)"
                >
                  {statusSubtitle}
                </text>
              </g>
            );
          })
        ) : (
          (() => {
            const standby = run.blueprint.executors;
            const n = Math.max(1, standby.length);
            const startY = midY - (Math.max(0, n - 1) * rowPitch) / 2;
            const centerX = colX(0);
            const dotY = dense ? -5 : -5.5;
            const topTextY = dense ? -2 : -2.5;
            const botTextY = dense ? 9.5 : 10.5;
            return standby.map((ex, idx) => {
              const y = startY + idx * rowPitch;
              const stroke = dispatchNodeStroke("queued", ex.executionMode);
              return (
                <g key={ex.agentKey} transform={`translate(${centerX}, ${y})`} data-flow-callsign={ex.callsign}>
                  <title>{`${ex.callsign} (${ex.displayLabel}) · ${ex.role} · ${shortExecutionModeLabel(ex.executionMode)}`}</title>
                  <rect
                    x={-nodeW / 2}
                    y={-nodeH / 2}
                    width={nodeW}
                    height={nodeH}
                    rx={9}
                    fill="var(--bg-raised)"
                    stroke={stroke}
                    strokeWidth="1.2"
                    strokeOpacity="0.68"
                  />
                  <circle cx={-nodeW / 2} cy={0} r={2.1} fill={stroke} opacity="0.8" />
                  <circle cx={nodeW / 2} cy={0} r={2.1} fill={stroke} opacity="0.35" />
                  <circle cx={-nodeW / 2 + 11} cy={dotY} r={2.3} fill={stroke} />
                  <text x={-nodeW / 2 + 19} y={topTextY} fill="var(--fg)" fontSize={dense ? "9" : "9.5"} fontWeight="600" fontFamily="var(--font-mono)">
                    {clipFlowLabel(ex.callsign, 18)}
                  </text>
                  <text x={nodeW / 2 - 8} y={topTextY} textAnchor="end" fill={stroke} fontSize="8" fontWeight="600" fontFamily="var(--font-mono)">
                    {shortExecutionModeLabel(ex.executionMode)}
                  </text>
                  <text x={-nodeW / 2 + 11} y={botTextY} fill="var(--fg-subtle)" fontSize={dense ? "8" : "8.3"} fontFamily="var(--font-mono)">
                    {clipFlowLabel(ex.displayLabel, 27)}
                  </text>
                </g>
              );
            });
          })()
        )}

        {/* Right: Sculpted Emergent Synthesis Core */}
        <g transform={`translate(${synthX}, ${midY})`}>
          {synthActive ? (
            <rect
              x={-synthW / 2 - 3}
              y={-23}
              width={synthW + 6}
              height={46}
              rx={13}
              stroke="var(--cyber)"
              strokeOpacity="0.48"
              strokeWidth="1.3"
              className="orch-nucleus-halo"
            />
          ) : null}
          <line x1={-16} y1={-22.5} x2={-16} y2={-19.5} stroke={synthDone ? "var(--ok)" : "var(--cyber)"} strokeOpacity="0.44" strokeWidth="1.2" strokeLinecap="round" />
          <line x1={0} y1={-22.5} x2={0} y2={-19.5} stroke={synthDone ? "var(--ok)" : "var(--brand)"} strokeOpacity="0.44" strokeWidth="1.2" strokeLinecap="round" />
          <line x1={16} y1={-22.5} x2={16} y2={-19.5} stroke={synthDone ? "var(--ok)" : "var(--cyber)"} strokeOpacity="0.44" strokeWidth="1.2" strokeLinecap="round" />
          <line x1={-16} y1={19.5} x2={-16} y2={22.5} stroke={synthDone ? "var(--ok)" : "var(--cyber)"} strokeOpacity="0.44" strokeWidth="1.2" strokeLinecap="round" />
          <line x1={0} y1={19.5} x2={0} y2={22.5} stroke={synthDone ? "var(--ok)" : "var(--brand)"} strokeOpacity="0.44" strokeWidth="1.2" strokeLinecap="round" />
          <line x1={16} y1={19.5} x2={16} y2={22.5} stroke={synthDone ? "var(--ok)" : "var(--cyber)"} strokeOpacity="0.44" strokeWidth="1.2" strokeLinecap="round" />
          <rect
            x={-synthW / 2}
            y={-20}
            width={synthW}
            height={40}
            rx={10}
            fill="var(--bg-raised)"
            stroke={synthDone ? "var(--ok)" : synthActive ? "var(--cyber)" : "var(--border-strong)"}
            strokeWidth={synthDone || synthActive ? "1.45" : "1.15"}
            strokeDasharray={!synthDone && !synthActive ? "3 3" : undefined}
          />
          <circle
            cx={-synthW / 2}
            cy={0}
            r={2.9}
            fill={synthDone ? "var(--ok)" : synthActive ? "var(--cyber)" : "var(--border-strong)"}
            stroke="var(--bg-raised)"
            strokeWidth="0.8"
            filter={synthActive || synthDone ? `url(#${glowId})` : undefined}
          />
          <text
            x={0}
            y={-3}
            textAnchor="middle"
            fill={synthDone ? "var(--ok-text)" : synthActive ? "var(--cyber-text)" : "var(--fg-subtle)"}
            fontSize="8.5"
            fontWeight="700"
            letterSpacing="0.06em"
            fontFamily="var(--font-mono)"
          >
            {synthDone ? "CONVERGED" : synthActive ? "MERGING" : "EMERGENCE"}
          </text>
          <text
            x={0}
            y={11.5}
            textAnchor="middle"
            fill={synthDone || synthActive ? "var(--fg)" : "var(--fg-muted)"}
            fontSize="10"
            fontWeight="600"
            fontFamily="var(--font-mono)"
          >
            {synthLabel}
          </text>
        </g>
      </svg>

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
            title={`Transactional workspace mode: ${run.txnMode}`}
          >
            {run.txnMode === "git-worktree" ? "Worktree" : run.txnMode === "nongit-shadow" ? "Shadow" : "In-Place"}
          </span>
        ) : null}

        {run.harborSummary ? (
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[10px] font-medium",
              run.harborSummary.status === "passed"
                ? "bg-ok-soft text-ok-text"
                : run.harborSummary.status === "tampered" || run.harborSummary.hostEscapeDetected
                  ? "bg-danger-soft text-danger-text"
                  : run.harborSummary.status === "failed"
                    ? "bg-warn-soft text-warn-text"
                    : "bg-sunken text-subtle",
            )}
            title={run.harborSummary.outputExcerpt?.slice(0, 240) ?? `Harbor ${run.harborSummary.stage}: ${run.harborSummary.status}`}
          >
            <ShieldCheckIcon size={10} />
            {run.harborSummary.stage}
            {run.harborSummary.status === "passed"
              ? run.harborSummary.executedTests !== null
                ? ` ${run.harborSummary.passedTests ?? 0}/${run.harborSummary.executedTests}`
                : " pass"
              : ` ${run.harborSummary.status}`}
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
          className="flex flex-col gap-1.5 rounded-xl border border-line/70 bg-sunken/45 px-3 py-2 font-mono text-[10.5px]"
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
          className="flex flex-col gap-2 rounded-xl border border-line/70 bg-sunken/50 px-3 py-2 font-mono text-[10.5px]"
          title={run.convergence.rationale}
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <span
              className={cn(
                "font-semibold uppercase",
                run.convergence.status === "converged"
                  ? "text-ok-text"
                  : run.convergence.status === "diverging"
                    ? "text-danger-text"
                    : run.convergence.status === "refining"
                      ? "text-warn-text"
                      : "text-cyber-text",
              )}
            >
              Convergence {run.convergence.score}% · {run.convergence.status}
            </span>
            <span className="text-muted">Verify {Math.round(run.convergence.verificationCoverage * 100)}%</span>
            <span className="text-muted">Agree {Math.round(run.convergence.agreementScore * 100)}%</span>
            <span className="text-muted">Diversity {Math.round(run.convergence.diversityScore * 100)}%</span>
            <span className="text-muted">InfoGain {Math.round(run.convergence.marginalGain * 100)}%</span>
            {run.convergence.certaintyScore !== null ? (
              <span className="text-muted">Certainty {Math.round(run.convergence.certaintyScore * 100)}%</span>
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
                  "rounded-md px-1.5 py-0.5 font-mono text-[10px] font-medium",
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
