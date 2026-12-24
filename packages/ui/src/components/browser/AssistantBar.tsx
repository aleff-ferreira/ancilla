import { useCallback, useEffect, useMemo, useRef, useState, type Ref } from "react";
import { useController } from "../../app/context.js";
import { errorMessage } from "../../client.js";
import { useAssistantCall } from "../assistant/api.js";
import { Chip, Notice } from "../assistant/parts.js";
import { Button } from "../ui/primitives.js";
import { ActionQuestionCard, type ActionAnswer } from "./ActionQuestion.js";
import { isLocalBrowserHost } from "./DownloadForm.js";
import { isActionQuestion, watchUrl, type Frame } from "./protocol.js";
import type { SocketLike } from "./session.js";
import { AssistantWatch, EMPTY_WATCH, type WatchView } from "./watch.js";

/**
 * The assistant's side of the Browser panel: while it browses, what it sees, what it did and the site it is waiting to open, with
 * the answers and a Stop; when it does not, a box to ask it to look something up and the sites you said yes or no to for good.
 * The panel's own tabs above are the person's and are never touched from here.
 */

export interface SiteRuleView {
  origin: string;
  decision: "allow" | "block";
  useSignIn?: boolean;
  at: number;
}

export type SiteAnswer = "task" | "always" | "task-signed-in" | "always-signed-in" | "not-now" | "block";

export interface AssistantBarViewProps {
  watch: WatchView;
  canvasRef?: Ref<HTMLCanvasElement>;
  /** The saved rules, or null while they are not loaded. */
  sites: SiteRuleView[] | null;
  sitesOpen: boolean;
  draft: string;
  busy: boolean;
  error: string | null;
  onDraft(text: string): void;
  onAsk(): void;
  onStop(): void;
  onAnswer(answer: SiteAnswer): void;
  onAction(answer: ActionAnswer, folder?: string, files?: string[]): void;
  onToggleSites(): void;
  onRemove(origin: string): void;
  onToggleSignIn?(origin: string, useSignIn: boolean): void;
  onPickNative?(currentFolder: string): Promise<{ supported: boolean; folder: string | null }>;
  onPickNativeFiles?(currentFolder: string, multiple: boolean): Promise<{ supported: boolean; files: string[] | null }>;
}

export function AssistantBarView(props: AssistantBarViewProps) {
  const { watch, sites } = props;
  const job = watch.job;
  const siteQuestionOrigin = job?.question && !isActionQuestion(job.question) ? job.question.origin : null;
  const [shareSignIn, setShareSignIn] = useState(false);
  useEffect(() => {
    setShareSignIn(false);
  }, [siteQuestionOrigin]);

  return (
    <section aria-label="The assistant's browsing" className="shrink-0 border-t border-line bg-raised">
      {job ? (
        <div className="space-y-2.5 px-3 py-2.5">
          <div className="flex items-start gap-2.5">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span aria-hidden="true" className="attention-pulse size-1.5 shrink-0 rounded-full bg-accent shadow-[0_0_0_2px_color-mix(in_oklab,var(--accent)_18%,transparent),0_0_6px_color-mix(in_oklab,var(--accent)_55%,transparent)]" />
                <p className="text-xs font-semibold text-fg">The assistant is browsing</p>
              </div>
              <p className="mt-0.5 truncate text-xs text-muted" title={job.goal}>
                {job.goal}
              </p>
            </div>
            <Button size="xs" variant="danger" disabled={props.busy} onClick={props.onStop}>
              Stop
            </Button>
          </div>
          {watch.tab ? <canvas ref={props.canvasRef} role="img" aria-label="What the assistant sees" className="aspect-[16/10] max-h-52 w-full rounded-lg border border-line bg-sunken object-contain shadow-sm" /> : null}
          {job.steps.length > 0 ? (
            <ol aria-label="What it did" className="space-y-0.5 rounded-lg bg-sunken/55 px-2.5 py-1.5 text-xs text-muted shadow-well">
              {job.steps.slice(-4).map((step, i) => (
                <li key={`${i}-${step}`} className="truncate">
                  {step}
                </li>
              ))}
            </ol>
          ) : null}
          {job.question && isActionQuestion(job.question) ? <ActionQuestionCard question={job.question} busy={props.busy} onPickNative={props.onPickNative} onPickNativeFiles={props.onPickNativeFiles} onAnswer={props.onAction} /> : null}
          {job.question && !isActionQuestion(job.question) ? (
            <div role="group" aria-label="A site the assistant wants to open" className="space-y-2 rounded-xl border border-line-strong/80 bg-bg p-3 shadow-card">
              <p className="text-xs leading-relaxed text-fg [overflow-wrap:anywhere]">
                It wants to open <span className="font-semibold">{job.question.origin}</span>
                {job.question.kind === "local" ? " (a page on this computer or your network)" : ""}. Allow it?
              </p>
              <label className="flex items-center gap-2 text-xs text-muted">
                <input type="checkbox" checked={shareSignIn} disabled={props.busy} onChange={(e) => setShareSignIn(e.currentTarget.checked)} />
                <span>Use my Browser sign-in on this site</span>
              </label>
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                <Button size="xs" variant="accent" disabled={props.busy} onClick={() => props.onAnswer(shareSignIn ? "task-signed-in" : "task")}>
                  Allow for this task
                </Button>
                <Button size="xs" variant="secondary" disabled={props.busy} onClick={() => props.onAnswer(shareSignIn ? "always-signed-in" : "always")}>
                  Always allow
                </Button>
                <Button size="xs" variant="secondary" disabled={props.busy} onClick={() => props.onAnswer("not-now")}>
                  Not now
                </Button>
                <Button size="xs" variant="danger" disabled={props.busy} onClick={() => props.onAnswer("block")}>
                  Block
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <form
          className="flex items-center gap-2 px-3 py-2"
          onSubmit={(event) => {
            event.preventDefault();
            props.onAsk();
          }}
        >
          <input
            aria-label="Ask the assistant to look something up on the web"
            placeholder="Ask the assistant to look something up…"
            value={props.draft}
            onChange={(event) => props.onDraft(event.target.value)}
            className="h-7 min-w-0 flex-1 rounded-lg border border-line bg-sunken px-2.5 text-xs text-fg outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-focus shadow-well"
          />
          <Button size="xs" variant="accent" type="submit" disabled={props.busy || props.draft.trim().length < 3}>
            Ask
          </Button>
        </form>
      )}
      {props.error ? (
        <div className="px-3 pb-2">
          <Notice tone="error">{props.error}</Notice>
        </div>
      ) : null}
      {!job ? (
        <div className="border-t border-line px-3 py-2">
          <button type="button" aria-expanded={props.sitesOpen} onClick={props.onToggleSites} className="text-xs font-medium text-muted transition-colors hover:text-fg">
            Sites it may open{sites ? ` (${sites.length})` : ""}
          </button>
          {props.sitesOpen ? (
            sites === null ? (
              <p className="mt-1.5 text-xs text-subtle">Loading…</p>
            ) : sites.length === 0 ? (
              <p className="mt-1.5 text-xs text-subtle">None saved. It asks before each new site.</p>
            ) : (
              <ul className="mt-2 space-y-1.5">
                {sites.map((rule) => (
                  <li key={rule.origin} className="flex items-center gap-2 rounded-lg bg-sunken/55 px-2 py-1 text-xs shadow-well">
                    <Chip tone={rule.decision === "block" ? "warn" : undefined}>{rule.decision === "allow" ? "Always allowed" : "Blocked"}</Chip>
                    {rule.decision === "allow" && rule.useSignIn ? <Chip>Sign-in shared</Chip> : null}
                    <span className="min-w-0 flex-1 truncate text-fg" title={rule.origin}>
                      {rule.origin}
                    </span>
                    {rule.decision === "allow" && props.onToggleSignIn ? (
                      <Button size="xs" variant="ghost" disabled={props.busy} onClick={() => props.onToggleSignIn?.(rule.origin, !rule.useSignIn)}>
                        {rule.useSignIn ? "Stop sharing sign-in" : "Share sign-in"}
                      </Button>
                    ) : null}
                    <Button size="xs" variant="ghost" disabled={props.busy} onClick={() => props.onRemove(rule.origin)}>
                      Remove
                    </Button>
                  </li>
                ))}
              </ul>
            )
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

export function AssistantBar() {
  const controller = useController();
  const call = useAssistantCall();
  const [watch, setWatch] = useState<WatchView>(EMPTY_WATCH);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sites, setSites] = useState<SiteRuleView[] | null>(null);
  const [sitesOpen, setSitesOpen] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const lastFrame = useRef<Frame | null>(null);
  const waiting = useRef<Frame | null>(null);
  const decoding = useRef(false);

  // The newest picture waiting is drawn; one still waiting when a newer comes is dropped, so a slow machine shows the latest.
  const draw = useCallback(() => {
    if (decoding.current) return;
    decoding.current = true;
    void (async () => {
      while (waiting.current) {
        const next = waiting.current;
        waiting.current = null;
        const target = canvas.current;
        if (!target) continue;
        try {
          const bitmap = await createImageBitmap(new Blob([next.jpeg as BlobPart], { type: "image/jpeg" }));
          if (target.width !== bitmap.width || target.height !== bitmap.height) {
            target.width = bitmap.width;
            target.height = bitmap.height;
          }
          target.getContext("2d")?.drawImage(bitmap, 0, 0);
          bitmap.close();
        } catch {
          /* a picture that cannot be decoded is skipped */
        }
      }
      decoding.current = false;
    })();
  }, []);

  const session = useMemo(
    () =>
      new AssistantWatch({
        url: () => watchUrl(controller.browserSocketUrl()),
        open: (url) => new WebSocket(url) as unknown as SocketLike,
        prepare: () => controller.prepareBrowserSocket(),
        onChange: setWatch,
        onFrame: (frame, done) => {
          done();
          lastFrame.current = frame;
          waiting.current = frame;
          draw();
        },
        retryMs: 3000,
      }),
    [controller, draw],
  );

  useEffect(() => {
    session.connect();
    return () => session.disconnect();
  }, [session]);

  // The canvas only exists while there is a task and a tab: the last picture is drawn again when it appears, so a page that is
  // not changing is not left blank.
  const hasJob = watch.job !== null;
  useEffect(() => {
    if (watch.tab && lastFrame.current && lastFrame.current.tabId === watch.tab) {
      waiting.current = lastFrame.current;
      draw();
    }
  }, [watch.tab, hasJob, draw]);

  const run = async (work: () => Promise<void>): Promise<void> => {
    setError(null);
    setBusy(true);
    try {
      await work();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const job = watch.job;
  return (
    <AssistantBarView
      watch={watch}
      canvasRef={canvas}
      sites={sites}
      sitesOpen={sitesOpen}
      draft={draft}
      busy={busy}
      error={error}
      onDraft={setDraft}
      onAsk={() =>
        void run(async () => {
          await call("POST", "/browse", { goal: draft.trim() });
          setDraft("");
        })
      }
      onStop={() => void run(async () => void (job && (await call("POST", `/tasks/${encodeURIComponent(job.taskId)}/cancel`, {}))))}
      onAnswer={(answer) => void run(async () => void (job && (await call("POST", `/tasks/${encodeURIComponent(job.taskId)}/site`, { answer }))))}
      onAction={(answer, folder, files) =>
        void run(async () =>
          void (job && (await call("POST", `/tasks/${encodeURIComponent(job.taskId)}/action`, { answer, ...(folder ? { folder } : {}), ...(files ? { files } : {}) }))),
        )
      }
      onToggleSites={() => {
        const next = !sitesOpen;
        setSitesOpen(next);
        if (next) void run(async () => setSites((await call<{ rules: SiteRuleView[] }>("GET", "/browse/sites")).rules));
      }}
      onRemove={(origin) => void run(async () => setSites((await call<{ rules: SiteRuleView[] }>("DELETE", "/browse/sites", { origin })).rules))}
      onToggleSignIn={(origin, useSignIn) => void run(async () => setSites((await call<{ rules: SiteRuleView[] }>("PATCH", "/browse/sites", { origin, useSignIn })).rules))}
      onPickNative={
        isLocalBrowserHost() && controller.hasBrowserHttp
          ? (current) => controller.browser<{ supported: boolean; folder: string | null }>("POST", "/downloads/pick-folder", { folder: current })
          : undefined
      }
      onPickNativeFiles={
        isLocalBrowserHost() && controller.hasBrowserHttp
          ? (current, multiple) => controller.browser<{ supported: boolean; files: string[] | null }>("POST", "/uploads/pick-files", { folder: current, multiple })
          : undefined
      }
    />
  );
}
