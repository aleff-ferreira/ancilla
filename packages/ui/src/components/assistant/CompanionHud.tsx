import { useEffect, useState } from "react";
import { useApp, useController } from "../../app/context.js";
import { errorMessage } from "../../client.js";
import {
  drawAcousticRibbon2D,
  getVoiceTelemetry,
  isDarkThemeActive,
  ProceduralCanvas,
  useReducedMotionPreference,
  useVoiceTelemetry,
} from "../../rendering/index.js";
import type { AssistantStatusView, AssistantTaskView, AssistantWriteCard } from "../../types.js";
import { MicrophoneIcon, PhoneDisconnectIcon } from "../ui/icons.js";
import { Button } from "../ui/primitives.js";
import { useTalk } from "../voice/talk.js";
import { useAssistantCall, useAssistantData } from "./api.js";
import { Avatar } from "./companion/Avatar.js";
import { Chip, Notice, taskAwaitsApproval } from "./parts.js";
import { WriteCardView, type WriteAnswer } from "./WriteCard.js";

export interface PulseBriefingItem {
  id: string;
  title: string;
  body: string;
  status: string;
  createdAt: number;
}

interface TauriActivitySnapshot {
  idleSeconds: number;
  isFullscreen: boolean;
  inCallOrDnd: boolean;
  appCategory: string;
  coi: number;
  blockedForCapture: boolean;
}

interface TauriWindowCapture {
  ok: boolean;
  blocked: boolean;
  reason?: string | null;
  appName: string;
  windowTitle: string;
  category: string;
}

export function redactWindowContextText(input: string): string {
  return input
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g, "[REDACTED_KEY]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer [REDACTED]")
    .replace(/(?:password|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi, "[REDACTED_SECRET]");
}

function invokeTauri(cmd: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke?: (c: string, a: Record<string, unknown>) => Promise<unknown> } })
    .__TAURI_INTERNALS__;
  if (internals && typeof internals.invoke === "function") {
    return internals.invoke(cmd, args).catch(() => null);
  }
  return Promise.resolve(null);
}

/**
 * Frameless always-on-top `400x500` Companion HUD (`/#/hud`).
 *
 * Hosts the live companion avatar, one-tap push-to-talk / hands-free voice call, quick DAG command launcher,
 * explicit Tier-1 window context shutter, morning/session-open `pulse_briefings`, and inline SHA-256 `WriteCardView` approvals.
 */
export function CompanionHud() {
  const controller = useController();
  const call = useAssistantCall();
  const voice = useTalk();
  const projects = useApp((s) => s.projects);
  const [bump, setBump] = useState(0);
  const status = useAssistantData<AssistantStatusView>("", bump);
  const tasksData = useAssistantData<{ tasks: AssistantTaskView[] }>("/tasks", bump);
  const [briefings, setBriefings] = useState<PulseBriefingItem[]>([]);
  const [command, setCommand] = useState("");
  const [taskProject, setTaskProject] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeWriteCard, setActiveWriteCard] = useState<AssistantWriteCard | null>(null);
  const [shutterActive, setShutterActive] = useState(false);
  const [windowContext, setWindowContext] = useState<{ appName: string; windowTitle: string; category: string } | null>(null);
  const [voiHold, setVoiHold] = useState<{ taskId: string; question: string } | null>(null);

  useEffect(() => {
    void invokeTauri("set_voice_call_active", { active: voice.live });
  }, [voice.live]);

  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let alive = true;
    const syncFocus = async () => {
      const snap = (await invokeTauri("desktop_activity_snapshot", {
        inCallOrDnd: voice.live ? true : null,
      })) as TauriActivitySnapshot | null;
      if (!alive || !snap || typeof snap.idleSeconds !== "number") return;
      await call("POST", "/focus", {
        idleSeconds: snap.idleSeconds,
        isFullscreen: Boolean(snap.isFullscreen),
        inCallOrDnd: Boolean(snap.inCallOrDnd || voice.live),
        appCategory: snap.appCategory,
      }).catch(() => undefined);
    };
    void syncFocus();
    const timer = setInterval(() => void syncFocus(), 30_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [call, voice.live]);

  useEffect(() => {
    let alive = true;
    call<{ briefings?: PulseBriefingItem[] }>("GET", "/briefings")
      .then((res) => {
        if (alive && Array.isArray(res?.briefings)) setBriefings(res.briefings.slice(0, 4));
      })
      .catch(() => {
        if (alive) setBriefings([]);
      });
    return () => {
      alive = false;
    };
  }, [call, bump]);

  const pausedConnectorTask = (tasksData.data?.tasks ?? []).find((t) => t.origin === "connector" && t.status === "paused") ?? null;

  useEffect(() => {
    if (!pausedConnectorTask) {
      setActiveWriteCard(null);
      return;
    }
    let alive = true;
    call<{ question: AssistantWriteCard | null }>("GET", `/connectors/question/${encodeURIComponent(pausedConnectorTask.id)}`)
      .then((res) => {
        if (alive) setActiveWriteCard(res.question);
      })
      .catch(() => {
        if (alive) setActiveWriteCard(null);
      });
    return () => {
      alive = false;
    };
  }, [call, pausedConnectorTask?.id, bump]);

  const lookAtWindow = async () => {
    setError(null);
    setShutterActive(true);
    try {
      const captured = (await invokeTauri("capture_active_window_context", {
        appName: "",
        windowTitle: "",
      })) as TauriWindowCapture | null;
      if (!captured) {
        const fallbackTitle = redactWindowContextText(document.title || "Current workspace");
        setWindowContext({ appName: "Browser", windowTitle: fallbackTitle, category: "browser" });
        return;
      }
      if (captured.blocked || !captured.ok) {
        setWindowContext(null);
        setError(captured.reason || "Capture refused: sensitive window.");
        return;
      }
      setWindowContext({
        appName: redactWindowContextText(captured.appName || "Desktop"),
        windowTitle: redactWindowContextText(captured.windowTitle || "Untitled"),
        category: captured.category || "general",
      });
    } finally {
      setTimeout(() => setShutterActive(false), 600);
    }
  };

  const submitCommand = async () => {
    const rawGoal = command.trim();
    const cwd = taskProject;
    if (cwd && !projects.some(p => p.cwd === cwd)) { setError("Choose an available project for this task."); return; }
    if (rawGoal.length < 3) return;
    const goal = windowContext
      ? `${rawGoal}\n\n[Active window (${windowContext.category}): ${windowContext.appName} — ${windowContext.windowTitle}]`
      : rawGoal;
    setBusy(true);
    setError(null);
    try {
      if (cwd) {
        const created = await call<{ task?: AssistantTaskView; voiQuestion?: string }>("POST", "/tasks", {
          goal,
          cwd,
          checkVoi: true,
        });
        if (created?.voiQuestion && created.task?.id) {
          setVoiHold({ taskId: created.task.id, question: created.voiQuestion });
        } else {
          setVoiHold(null);
        }
      } else {
        await call("POST", "/memories", { text: goal });
      }
      setCommand("");
      setWindowContext(null);
      setBump((n) => n + 1);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const actOnTask = async (taskId: string, action: "approve" | "cancel") => {
    setBusy(true);
    setError(null);
    try {
      await call("POST", `/tasks/${encodeURIComponent(taskId)}/${action}`, {});
      if (voiHold?.taskId === taskId) setVoiHold(null);
      setBump((n) => n + 1);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const resolveVoiHold = async (action: "approve" | "cancel") => {
    if (!voiHold) return;
    await actOnTask(voiHold.taskId, action);
  };

  const answerWrite = async (cardId: string, answer: WriteAnswer) => {
    setBusy(true);
    setError(null);
    try {
      await call("POST", `/connectors/question/${encodeURIComponent(cardId)}`, { answer });
      setBump((n) => n + 1);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const dismissBriefing = async (id: string) => {
    try {
      await call("POST", `/briefings/${encodeURIComponent(id)}/read`, {});
      setBump((n) => n + 1);
    } catch {
      setBriefings((prev) => prev.filter((b) => b.id !== id));
    }
  };

  const profile = status.data?.profile;
  const companionName = profile?.name ?? "Companion";
  const waitingCount = status.data?.tasks?.needsYou ?? 0;
  const telemetry = useVoiceTelemetry();
  const reducedMotion = useReducedMotionPreference();
  const audioLive = telemetry.active && (telemetry.micRms > 0.004 || telemetry.voiceRms > 0.004);
  const hudMood = busy ? "working" : voice.live ? "working" : waitingCount > 0 ? "attention" : "idle";

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-bg text-fg select-none">
      <header
        data-tauri-drag-region
        className="glass-surface flex shrink-0 items-center justify-between gap-2 border-b border-line px-3 py-2 shadow-[var(--rim-top)]"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          {profile ? (
            <div className="relative flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-full border border-line-strong/85 bg-sunken shadow-[var(--ao-contact)]">
              <Avatar spec={profile.character.avatar} name={companionName} mood={hudMood} size={44} stage look />
            </div>
          ) : null}
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm leading-tight font-semibold text-fg">{companionName}</p>
            <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
              <span
                aria-hidden="true"
                className={`size-1.5 shrink-0 rounded-full ${
                  voice.live
                    ? "bg-brand shadow-[0_0_6px_color-mix(in_oklch,var(--brand)_65%,transparent)]"
                    : waitingCount > 0
                      ? "bg-warn"
                      : "bg-ok"
                }`}
              />
              <p className="min-w-0 truncate text-[11px] text-muted">
                {voice.live ? "In live call" : waitingCount > 0 ? `${waitingCount} waiting on you` : "Ready"}
              </p>
              {voice.live || audioLive ? (
                <span className="hidden shrink-0 items-center rounded-md border border-line/70 bg-sunken/80 px-1 py-0.5 min-[360px]:inline-flex">
                  <ProceduralCanvas
                    width={42}
                    height={12}
                    prefer2D
                    active={!reducedMotion}
                    className="block h-3 w-[42px]"
                    onDrawCanvas2D={(ctx, frame) => {
                      const snap = getVoiceTelemetry();
                      drawAcousticRibbon2D(ctx, snap.bands, snap.micRms, snap.voiceRms, {
                        width: frame.width,
                        height: frame.height,
                        darkTheme: isDarkThemeActive(),
                        phaseSec: frame.elapsedSec,
                        reducedMotion: frame.reducedMotion,
                      });
                    }}
                  />
                </span>
              ) : null}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {controller.hasVoice ? (
            <Button
              size="xs"
              variant={voice.live ? "danger" : "accent"}
              onClick={voice.talk}
              aria-label={voice.live ? "End call" : "Start voice call"}
            >
              {voice.live ? <PhoneDisconnectIcon size={12} /> : <MicrophoneIcon size={12} />}
              {voice.live ? "End" : "Talk"}
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="secondary"
            onClick={() => {
              if ("__TAURI_INTERNALS__" in window) {
                void invokeTauri("open_main_workspace");
              } else {
                window.location.hash = "#/assistant";
              }
            }}
          >
            Workspace
          </Button>
        </div>
      </header>

      <main className="min-w-0 flex-1 space-y-2.5 overflow-y-auto p-3 select-text">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitCommand();
          }}
          className="space-y-2"
        >
          <select aria-label="Quick action" value={taskProject} onChange={e => setTaskProject(e.currentTarget.value)}
            className="h-7 w-full rounded-lg border border-line bg-sunken px-2 text-xs text-fg outline-none transition-colors focus-visible:ring-2 focus-visible:ring-focus">
            <option value="">Save a general note</option>
            {projects.map(p => <option key={p.cwd} value={p.cwd}>Delegate a task in {p.displayName}</option>)}
          </select>
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              aria-label="Quick command or note"
              value={command}
              onChange={(e) => setCommand(e.currentTarget.value)}
              placeholder={taskProject ? "Describe the task..." : "Write a note to remember..."}
              className="h-8 min-w-[140px] flex-1 rounded-lg border border-line bg-sunken px-2.5 text-xs text-fg outline-none transition-colors placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-focus"
            />
            <div className="flex shrink-0 items-center gap-1.5">
              <Button size="xs" variant="secondary" type="button" disabled={busy} onClick={() => void lookAtWindow()} title="Explicitly capture current window title with pre-capture secret redaction">
                Look at window
              </Button>
              <Button size="xs" variant="accent" type="submit" disabled={busy || command.trim().length < 3}>
                {taskProject ? "Run" : "Save note"}
              </Button>
            </div>
          </div>
          {shutterActive || windowContext ? (
            <div role="status" aria-live="polite" className="flex items-center justify-between gap-2 rounded-lg border border-line bg-sunken/90 px-2.5 py-1.5 text-[11px] shadow-[var(--rim-top)]">
              <span className="truncate text-fg">
                {shutterActive
                  ? "Shutter active: reading focused window metadata..."
                  : `Attached window: ${windowContext?.appName} — ${windowContext?.windowTitle}`}
              </span>
              {windowContext ? (
                <button type="button" onClick={() => setWindowContext(null)} className="shrink-0 text-muted transition-colors hover:text-fg">
                  Clear
                </button>
              ) : null}
            </div>
          ) : null}
        </form>

        {error ? <Notice tone="error">{error}</Notice> : null}

        {voiHold ? (
          <section aria-label="Clarification needed" className="space-y-2 rounded-xl border border-line-strong/75 bg-raised p-3 shadow-[var(--ao-contact)]">
            <p className="text-xs font-medium text-fg [overflow-wrap:anywhere]">{voiHold.question}</p>
            <div className="flex flex-wrap gap-2">
              <Button size="xs" variant="accent" disabled={busy} onClick={() => void resolveVoiHold("approve")}>
                Proceed anyway
              </Button>
              <Button size="xs" variant="ghost" disabled={busy} onClick={() => void resolveVoiHold("cancel")}>
                Cancel &amp; clarify
              </Button>
            </div>
          </section>
        ) : null}

        {activeWriteCard ? (
          <section aria-label="Pending write approval">
            <WriteCardView card={activeWriteCard} busy={busy} onAnswer={(ans) => void answerWrite(activeWriteCard.id, ans)} />
          </section>
        ) : null}

        {briefings.length > 0 ? (
          <section aria-label="Pulse briefings" className="space-y-2">
            <p className="text-[11px] font-medium tracking-wide text-subtle uppercase">Pulse Briefings</p>
            {briefings.map((b) => (
              <div key={b.id} className="space-y-1 rounded-xl border border-line-strong/75 bg-raised p-3 shadow-[var(--ao-contact)]">
                <div className="flex items-start justify-between gap-2">
                  <p className="min-w-0 text-xs font-medium text-fg [overflow-wrap:anywhere]">{b.title}</p>
                  <Button size="xs" variant="ghost" onClick={() => void dismissBriefing(b.id)}>
                    Dismiss
                  </Button>
                </div>
                <p className="whitespace-pre-wrap text-xs text-muted [overflow-wrap:anywhere]">{b.body}</p>
              </div>
            ))}
          </section>
        ) : null}

        {(tasksData.data?.tasks ?? []).slice(0, 4).map((t) => {
          const needsApproval = taskAwaitsApproval(t);
          return (
            <div key={t.id} className="space-y-2 rounded-xl border border-line-strong/75 bg-raised px-3 py-2.5 shadow-[var(--ao-contact)]">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-medium text-fg">{t.title}</p>
                  <p className="truncate text-[11px] text-muted">{t.reason || t.status}</p>
                </div>
                <Chip tone={t.status === "blocked" || t.status === "paused" ? "warn" : "plain"}>
                  {needsApproval ? "needs approval" : t.status}
                </Chip>
              </div>
              {needsApproval && voiHold?.taskId !== t.id ? (
                <div className="flex flex-wrap gap-1.5">
                  <Button size="xs" variant="accent" disabled={busy} onClick={() => void actOnTask(t.id, "approve")}>
                    Approve
                  </Button>
                  <Button size="xs" variant="danger" disabled={busy} onClick={() => void actOnTask(t.id, "cancel")}>
                    Decline
                  </Button>
                </div>
              ) : null}
            </div>
          );
        })}
      </main>
    </div>
  );
}
