import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useApp, useController, useNow } from "../../app/context.js";
import { errorMessage } from "../../client.js";
import type {
  AssistantProfileView,
  ConnectedTurnResult,
  MachineTurnImage,
  MachineTurnToolResult,
  PendingAuthorizationView,
  VoiceConversationView,
  VoiceUtteranceView,
} from "../../types.js";
import { CpuIcon, MonitorIcon, PaperPlaneRightIcon, PlusIcon, ShieldWarningIcon } from "../ui/icons.js";
import { resolveMachineImageSrc } from "../../model/format.js";
import { Markdown } from "../ui/Markdown.js";
import { Button, Spinner, cn } from "../ui/primitives.js";
import { ago } from "./api.js";
import { Chip, Notice } from "./parts.js";

function createConversationId(): string {
  const rand = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
    : `${Date.now().toString(36)}${Math.random().toString(16).slice(2, 8)}`;
  return `cv_${rand}`;
}

function createClientTurnId(): string {
  const rand = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
    : `${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 8)}`;
  return `ct_${rand}`;
}

interface TurnMetaRecord {
  turn: number;
  toolsRan: string[];
  toolResults?: MachineTurnToolResult[];
  images?: MachineTurnImage[];
}

export function AssistantChatPanel(props: {
  profile: AssistantProfileView;
  bump: number;
  changed: () => void;
}) {
  const controller = useController();
  const projects = useApp((s) => s.projects);
  const companionApprovals = useApp((s) => s.companionApprovals);
  const companionTurnRev = useApp((s) => s.companionTurnRev);
  const now = useNow(30_000);

  const [conversations, setConversations] = useState<VoiceConversationView[]>([]);
  const [activeId, setActiveId] = useState<string>(() => createConversationId());
  const [persistedIds, setPersistedIds] = useState<Set<string>>(() => new Set());
  const [utterances, setUtterances] = useState<VoiceUtteranceView[]>([]);
  const [turnMeta, setTurnMeta] = useState<Record<number, TurnMetaRecord>>({});
  const [selectedProject, setSelectedProject] = useState<string>("");
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [loadingTranscript, setLoadingTranscript] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [approvalNotice, setApprovalNotice] = useState<string | null>(null);

  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const transcriptReqRef = useRef(0);
  const convListReqRef = useRef(0);
  const persistedIdsRef = useRef<Set<string>>(new Set());
  const hasUserSelectedRef = useRef(false);
  const hasVoiceApi = typeof controller.client.voice === "function";

  const loadConversations = useCallback(async () => {
    if (!hasVoiceApi) return;
    const reqSeq = ++convListReqRef.current;
    try {
      const res = await controller.voice<{ conversations?: VoiceConversationView[] }>("GET", "/conversations?limit=50");
      if (reqSeq !== convListReqRef.current) return;
      const list = Array.isArray(res.conversations) ? res.conversations : [];
      setConversations(list);
      const nextPersisted = new Set(persistedIdsRef.current);
      for (const c of list) {
        nextPersisted.add(c.id);
      }
      persistedIdsRef.current = nextPersisted;
      setPersistedIds(nextPersisted);
      setActiveId((curr) => {
        if (list.some((c) => c.id === curr) || hasUserSelectedRef.current) return curr;
        const fallback = list[0]?.id ?? curr;
        activeIdRef.current = fallback;
        return fallback;
      });
    } catch {
      /* non-fatal: user can still start a new conversation with createIfMissing */
    }
  }, [controller, hasVoiceApi]);

  const loadTranscript = useCallback(async (conversationId: string) => {
    if (!hasVoiceApi || !persistedIdsRef.current.has(conversationId)) return;
    const reqSeq = ++transcriptReqRef.current;
    setLoadingTranscript(true);
    try {
      const res = await controller.voice<{
        conversation?: VoiceConversationView;
        utterances?: VoiceUtteranceView[];
      }>("GET", `/conversations/${encodeURIComponent(conversationId)}?limit=400`);
      if (reqSeq !== transcriptReqRef.current || activeIdRef.current !== conversationId) {
        return;
      }
      if (Array.isArray(res.utterances)) {
        setUtterances(res.utterances);
      }
      setSelectedProject(res.conversation?.project ?? "");
      setError(null);
    } catch (err) {
      if (reqSeq !== transcriptReqRef.current || activeIdRef.current !== conversationId) {
        return;
      }
      const statusCode = typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : null;
      if (statusCode !== 404) {
        setError(errorMessage(err));
      }
    } finally {
      if (reqSeq === transcriptReqRef.current) {
        setLoadingTranscript(false);
      }
    }
  }, [controller, hasVoiceApi]);

  useEffect(() => {
    void loadConversations();
    void controller.loadCompanionApprovals();
  }, [loadConversations, controller, props.bump]);

  useEffect(() => {
    void loadTranscript(activeId);
  }, [activeId, companionTurnRev, loadTranscript]);

  const handleNewConversation = () => {
    const nextId = createConversationId();
    hasUserSelectedRef.current = true;
    transcriptReqRef.current += 1;
    activeIdRef.current = nextId;
    setLoadingTranscript(false);
    setActiveId(nextId);
    setSelectedProject("");
    setUtterances([]);
    setTurnMeta({});
    setError(null);
    setApprovalNotice(null);
  };

  const handleSelectConversation = (nextId: string) => {
    hasUserSelectedRef.current = true;
    transcriptReqRef.current += 1;
    activeIdRef.current = nextId;
    setLoadingTranscript(false);
    setActiveId(nextId);
    setSelectedProject(conversations.find((c) => c.id === nextId)?.project ?? "");
    setUtterances([]);
    setTurnMeta({});
    setError(null);
    setApprovalNotice(null);
  };

  const handleSend = async () => {
    const trimmed = draft.trim();
    if (!trimmed || sending || !props.profile.enabled) return;

    hasUserSelectedRef.current = true;
    setSending(true);
    setError(null);
    setApprovalNotice(null);
    const targetConvId = activeIdRef.current;
    const optimisticAt = Date.now();
    const optimisticUser: VoiceUtteranceView = {
      id: -optimisticAt,
      turn: utterances.length + 1,
      role: "user",
      source: "text",
      text: trimmed,
      heard: null,
      interrupted: false,
      at: optimisticAt,
    };
    setUtterances((prev) => [...prev, optimisticUser]);
    setDraft("");

    try {
      const result: ConnectedTurnResult = await controller.sendAssistantTurn(targetConvId, trimmed, {
        project: selectedProject || null,
        createIfMissing: true,
        clientTurnId: createClientTurnId(),
      });

      const nextPersisted = new Set(persistedIdsRef.current);
      nextPersisted.add(result.conversationId);
      persistedIdsRef.current = nextPersisted;
      setPersistedIds(nextPersisted);

      const stillViewingTurn =
        activeIdRef.current === targetConvId || activeIdRef.current === result.conversationId;

      if (stillViewingTurn) {
        if (result.conversationId !== activeIdRef.current) {
          activeIdRef.current = result.conversationId;
          setActiveId(result.conversationId);
        }

        if (result.toolsRan.length > 0 || (result.toolResults?.length ?? 0) > 0 || (result.images?.length ?? 0) > 0) {
          setTurnMeta((prev) => ({
            ...prev,
            [result.turn]: {
              turn: result.turn,
              toolsRan: result.toolsRan,
              toolResults: result.toolResults,
              images: result.images,
            },
          }));
        }

        setUtterances((prev) => {
          const withoutOptimistic = prev.filter((u) => u.id !== optimisticUser.id);
          const appended: VoiceUtteranceView[] = [];
          if (result.userUtterance) {
            appended.push({
              id: result.userUtterance.id,
              turn: result.userUtterance.turn,
              role: "user",
              source: "text",
              text: result.userUtterance.text,
              heard: null,
              interrupted: false,
              at: optimisticAt,
            });
          } else {
            appended.push({ ...optimisticUser, turn: result.turn });
          }
          if (result.assistantUtterance) {
            appended.push({
              id: result.assistantUtterance.id,
              turn: result.assistantUtterance.turn,
              role: "assistant",
              source: "text",
              text: result.assistantUtterance.text,
              heard: null,
              interrupted: false,
              at: Date.now(),
            });
          }
          const existingIds = new Set(withoutOptimistic.map((u) => u.id));
          return [...withoutOptimistic, ...appended.filter((u) => !existingIds.has(u.id))];
        });
      }

      props.changed();
    } catch (err) {
      if (activeIdRef.current === targetConvId) {
        setUtterances((prev) => prev.filter((u) => u.id !== optimisticUser.id));
        setDraft(trimmed);
        setError(errorMessage(err));
      }
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSend();
    }
  };

  const handleDecideApproval = async (approval: PendingAuthorizationView, allow: boolean) => {
    if (decidingId) return;
    setDecidingId(approval.id);
    setApprovalNotice(null);
    try {
      const res = await controller.decideCompanionApproval(approval.id, allow);
      if (res.message) {
        setApprovalNotice(res.message);
      }
      props.changed();
      void loadTranscript(activeIdRef.current);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setDecidingId(null);
    }
  };

  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === activeId) ?? null,
    [conversations, activeId],
  );

  return (
    <div className="mt-6 flex flex-col gap-4">
      <div className="ancilla-surface-elevated flex flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-2.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <label className="sr-only" htmlFor="assistant-chat-conv">Conversation</label>
          <select
            id="assistant-chat-conv"
            aria-label="Conversation"
            value={activeId}
            onChange={(e) => handleSelectConversation(e.currentTarget.value)}
            className="h-7 min-w-0 max-w-full rounded-lg border border-transparent bg-sunken px-2 text-xs text-fg outline-none transition-colors focus-visible:ring-2 focus-visible:ring-focus sm:max-w-[240px] shadow-well"
          >
            {!persistedIds.has(activeId) ? (
              <option value={activeId}>New conversation</option>
            ) : null}
            {conversations.map((conv) => (
              <option key={conv.id} value={conv.id}>
                {conv.title || `Chat (${conv.turns} turns)`}
              </option>
            ))}
          </select>

          <label className="sr-only" htmlFor="assistant-chat-project">Project scope</label>
          <select
            id="assistant-chat-project"
            aria-label="Project scope"
            value={selectedProject}
            onChange={(e) => setSelectedProject(e.currentTarget.value)}
            className="h-7 min-w-0 max-w-full rounded-lg border border-transparent bg-sunken px-2 text-xs text-muted outline-none transition-colors focus-visible:ring-2 focus-visible:ring-focus sm:max-w-[200px] shadow-well"
          >
            <option value="">General (no project)</option>
            {projects.map((proj) => (
              <option key={proj.cwd} value={proj.cwd}>
                {proj.displayName}
              </option>
            ))}
          </select>

          {activeConversation ? (
            <span className="text-2xs text-subtle">
              Updated {ago(activeConversation.updatedAt, now)}
            </span>
          ) : null}
        </div>

        <Button size="xs" variant="secondary" onClick={handleNewConversation}>
          <PlusIcon size={12} /> New chat
        </Button>
      </div>

      {error ? <Notice tone="error">{error}</Notice> : null}
      {approvalNotice ? <Notice tone="info">{approvalNotice}</Notice> : null}

      {companionApprovals.length > 0 ? (
        <div className="flex flex-col gap-2" aria-label="Pending authorizations">
          {companionApprovals.map((approval) => (
            <div
              key={approval.id}
              role="region"
              aria-label={`Authorization request: ${approval.title}`}
              className="rounded-xl border border-warn-line bg-warn-soft/20 px-3.5 py-3 shadow-[var(--ao-contact)]"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <ShieldWarningIcon size={15} className="shrink-0 text-warn-text" />
                  <span className="truncate text-xs font-semibold text-fg">{approval.title}</span>
                </div>
                <Chip tone="warn">{approval.kind}</Chip>
              </div>
              <p className="mt-1.5 rounded-md bg-sunken/90 px-2.5 py-1.5 font-mono text-[11px] whitespace-pre-wrap text-fg/90 [overflow-wrap:anywhere] shadow-tag">
                {approval.detail}
              </p>
              <div className="mt-2.5 flex items-center justify-end gap-2">
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={decidingId === approval.id}
                  onClick={() => void handleDecideApproval(approval, false)}
                >
                  {approval.denyLabel || "Deny"}
                </Button>
                <Button
                  size="xs"
                  variant="accent"
                  loading={decidingId === approval.id}
                  onClick={() => void handleDecideApproval(approval, true)}
                >
                  {approval.allowLabel || "Allow"}
                </Button>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      <div className="ancilla-surface-elevated flex min-h-[260px] max-h-[520px] flex-col gap-3 overflow-y-auto rounded-2xl p-4">
        {loadingTranscript && utterances.length === 0 ? (
          <div className="flex items-center gap-2 text-xs text-muted">
            <Spinner size={12} /> Loading conversation…
          </div>
        ) : utterances.length === 0 ? (
          <div className="my-auto flex flex-col items-center justify-center py-8 text-center">
            <MonitorIcon size={22} className="text-subtle" />
            <p className="mt-2 text-sm font-medium text-fg">
              Ask {props.profile.name} to inspect or control the machine
            </p>
            <p className="mt-1 max-w-[46ch] text-xs text-muted">
              Connected turns have direct access to screen observation, accessibility trees, pointer/keyboard actions, windows, clipboard, and OS tools.
            </p>
          </div>
        ) : (
          utterances.map((u) => {
            const meta = u.role === "assistant" ? turnMeta[u.turn] : undefined;
            const isUser = u.role === "user";
            return (
              <div
                key={`${u.id}-${u.turn}-${u.role}`}
                className={cn(
                  "flex flex-col gap-1.5 rounded-xl px-3.5 py-2.5 shadow-[var(--rim-top)]",
                  isUser ? "ml-auto max-w-[85%] border border-line/60 bg-sunken text-fg" : "mr-auto w-full border border-line/75 bg-bg/70 text-fg",
                )}
              >
                <div className="flex items-center justify-between gap-2 text-2xs text-subtle">
                  <span className="font-medium text-muted">
                    {isUser ? "You" : props.profile.name}
                  </span>
                  <span>{u.source}</span>
                </div>

                {meta && meta.toolsRan.length > 0 ? (
                  <div className="flex flex-wrap gap-1 py-0.5" aria-label="Tools run">
                    {meta.toolsRan.map((toolName, idx) => {
                      const isMachine = toolName.startsWith("machine_");
                      return (
                        <Chip key={`${toolName}-${idx}`} tone={isMachine ? "accent" : "plain"}>
                          {isMachine ? <CpuIcon size={11} className="mr-1" /> : null}
                          {toolName}
                        </Chip>
                      );
                    })}
                  </div>
                ) : null}

                {meta?.toolResults && meta.toolResults.length > 0 ? (
                  <div className="flex flex-col gap-1.5 py-0.5">
                    {meta.toolResults.map((tr, idx) => {
                      const receipt = tr.receipt && typeof tr.receipt === "object" && !Array.isArray(tr.receipt)
                        ? tr.receipt
                        : null;
                      const tier = receipt && typeof receipt.tier === "string" && ["os", "cdp", "ax", "hid"].includes(receipt.tier)
                        ? receipt.tier.toUpperCase()
                        : null;
                      const elapsedMs = receipt && typeof receipt.elapsedMs === "number" && Number.isFinite(receipt.elapsedMs) && receipt.elapsedMs >= 0
                        ? Math.round(receipt.elapsedMs)
                        : null;
                      const aw = receipt?.activeWindow &&
                        typeof receipt.activeWindow === "object" &&
                        !Array.isArray(receipt.activeWindow) &&
                        typeof receipt.activeWindow.appName === "string" &&
                        typeof receipt.activeWindow.title === "string"
                        ? receipt.activeWindow
                        : null;
                      return (
                        <div key={`${tr.tool}-${idx}`} className="rounded-lg border border-transparent bg-sunken/80 px-2.5 py-1.5 text-xs shadow-well">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono font-medium text-fg">{tr.tool}</span>
                            {tier ? <Chip tone="accent">{tier}</Chip> : null}
                            {elapsedMs !== null ? <span className="font-mono text-2xs text-subtle">{elapsedMs}ms</span> : null}
                            {aw ? (
                              <span className="truncate text-2xs text-muted">
                                {aw.appName}{aw.title ? ` — ${aw.title}` : ""}
                              </span>
                            ) : null}
                          </div>
                          {tr.text ? <p className="mt-1 text-2xs text-muted">{tr.text}</p> : null}
                          {tr.error && typeof tr.error.message === "string" ? (
                            <p className="mt-1 text-2xs text-danger-text">{tr.error.message}</p>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                ) : null}

                {meta?.images && meta.images.length > 0 ? (
                  <div className="flex flex-wrap gap-2 py-1">
                    {meta.images.map((img, idx) => {
                      const src = resolveMachineImageSrc(img);
                      const hasDims =
                        typeof img.width === "number" && Number.isFinite(img.width) && img.width > 0 &&
                        typeof img.height === "number" && Number.isFinite(img.height) && img.height > 0;
                      const mimeLabel = typeof img.mimeType === "string" && img.mimeType.length > 0 ? ` · ${img.mimeType}` : "";
                      return src ? (
                        <img
                          key={idx}
                          src={src}
                          alt={`Machine capture ${idx + 1}`}
                          className="max-h-56 rounded-lg border border-line object-contain"
                        />
                      ) : (
                        <Chip key={idx} tone="plain">
                          {hasDims ? `${Math.round(img.width!)}×${Math.round(img.height!)}` : "image"}{mimeLabel}
                        </Chip>
                      );
                    })}
                  </div>
                ) : null}

                <Markdown text={u.text} className="text-sm text-fg" />
              </div>
            );
          })
        )}
        {sending ? (
          <div className="flex items-center gap-2 px-2 text-xs text-muted">
            <Spinner size={12} /> {props.profile.name} is thinking…
          </div>
        ) : null}
        <div ref={scrollEndRef} />
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleSend();
        }}
        className="ancilla-surface-elevated flex flex-col gap-2 rounded-2xl p-3"
      >
        <label htmlFor="assistant-chat-input" className="sr-only">Message assistant</label>
        <textarea
          id="assistant-chat-input"
          rows={3}
          value={draft}
          disabled={!props.profile.enabled || sending}
          placeholder={props.profile.enabled ? `Message ${props.profile.name}… (Enter to send, Shift+Enter for newline)` : "Switch the assistant on to send messages"}
          onChange={(e) => setDraft(e.currentTarget.value)}
          onKeyDown={handleKeyDown}
          className="w-full resize-none rounded-xl border border-transparent bg-sunken px-3 py-2 text-sm text-fg outline-none transition-colors placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50 shadow-well"
        />
        <div className="flex items-center justify-between gap-2">
          <span className="text-2xs text-subtle">
            Text turns run connected with built-in machine control &amp; AuthorizationHub gating.
          </span>
          <Button
            type="submit"
            size="sm"
            variant="accent"
            loading={sending}
            disabled={!props.profile.enabled || !draft.trim() || sending}
          >
            <PaperPlaneRightIcon size={13} /> Send
          </Button>
        </div>
      </form>
    </div>
  );
}
