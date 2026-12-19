import { useEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent } from "react";
import { useApp, useController, useNow } from "../../app/context.js";
import { basename, relativeTime } from "../../model/format.js";
import { projectForCwd } from "../../model/status.js";
import type { SessionSummary } from "../../types.js";
import {
  ArchiveIcon,
  ArrowUUpLeftIcon,
  FolderIcon,
  MagnifyingGlassIcon,
  PencilSimpleIcon,
  TrashIcon,
  XIcon,
} from "../ui/icons.js";
import { Modal } from "../ui/overlays.js";
import { Button, IconButton, Spinner, cn } from "../ui/primitives.js";

export function ArchivedThreadsModal(): JSX.Element {
  const ctrl = useController();
  const openState = useApp((s) => s.archivedThreadsOpen);
  const isOpen = openState !== false;
  const initialProjectCwd = typeof openState === "object" ? openState.projectCwd : null;

  return (
    <Modal
      open={isOpen}
      onOpenChange={(next) => ctrl.setArchivedThreadsOpen(next)}
      title="Archived threads"
      hideTitle
      bare
      className="top-[10vh] w-[min(680px,calc(100vw-32px))] overflow-hidden"
    >
      {isOpen ? <ArchivedThreadsBody initialProjectCwd={initialProjectCwd} /> : null}
    </Modal>
  );
}

export function ArchivedThreadsBody({
  initialProjectCwd,
  initialSessions,
}: {
  initialProjectCwd: string | null;
  initialSessions?: SessionSummary[];
}): JSX.Element {
  const ctrl = useController();
  const projects = useApp((s) => s.projects);
  const now = useNow(60_000);

  const [sessions, setSessions] = useState<SessionSummary[]>(() => initialSessions ?? []);
  const [loading, setLoading] = useState(() => initialSessions === undefined);
  const [query, setQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState<string | null>(initialProjectCwd);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const renameSettledIdRef = useRef<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    ctrl
      .listArchivedSessions()
      .then((list) => {
        if (active) {
          setSessions(list.sort((a, b) => (a.activityAt < b.activityAt ? 1 : -1)));
          setLoading(false);
        }
      })
      .catch(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [ctrl]);

  const projectOptions = useMemo(() => {
    const seenCwds = new Map<string, string>();
    if (initialProjectCwd) {
      const initialProj = projectForCwd(projects, initialProjectCwd);
      seenCwds.set(initialProj?.cwd ?? initialProjectCwd, initialProj?.displayName ?? basename(initialProjectCwd));
    }
    for (const s of sessions) {
      const proj = projectForCwd(projects, s.cwd);
      const key = proj?.cwd ?? s.cwd;
      const label = s.scope === "general" ? "General" : proj?.displayName ?? basename(s.cwd);
      if ((key || s.scope === "general") && !seenCwds.has(key)) {
        seenCwds.set(key, label);
      }
    }
    return [...seenCwds.entries()].map(([cwd, label]) => ({ cwd, label }));
  }, [sessions, projects, initialProjectCwd]);

  const filteredSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sessions.filter((sess) => {
      if (projectFilter !== null) {
        const filterProj = projects.find((p) => p.cwd === projectFilter);
        const matchesProject = filterProj
          ? filterProj.folders.some((f) => f.cwd === sess.cwd)
          : sess.cwd === projectFilter;
        if (!matchesProject) return false;
      }
      if (!q) return true;
      const proj = projectForCwd(projects, sess.cwd);
      const folder = proj?.folders.find((f) => f.cwd === sess.cwd);
      return (
        (sess.scope === "general" && "general".includes(q)) ||
        sess.title.toLowerCase().includes(q) ||
        sess.cwd.toLowerCase().includes(q) ||
        sess.sessionId.toLowerCase().includes(q) ||
        Boolean(proj?.displayName.toLowerCase().includes(q)) ||
        Boolean(folder?.displayName.toLowerCase().includes(q))
      );
    });
  }, [sessions, query, projectFilter, projects]);

  const handleRestore = async (session: SessionSummary, openAfter: boolean): Promise<void> => {
    if (busyId) return;
    setBusyId(session.sessionId);
    const ok = await ctrl.unarchive(session);
    setBusyId(null);
    if (ok) {
      setSessions((prev) => prev.filter((item) => item.sessionId !== session.sessionId));
      if (openAfter) {
        ctrl.setArchivedThreadsOpen(false);
        ctrl.openThread(session.sessionId);
      }
    }
  };

  const commitRename = async (session: SessionSummary, cancelled = false): Promise<void> => {
    if (renameSettledIdRef.current === session.sessionId) return;
    renameSettledIdRef.current = session.sessionId;
    const trimmed = renameText.trim();
    setRenamingId(null);
    if (cancelled || !trimmed || trimmed === session.title) return;
    setSessions((prev) =>
      prev.map((item) => (item.sessionId === session.sessionId ? { ...item, title: trimmed } : item)),
    );
    const updated = await ctrl.renameArchivedSession(session.sessionId, trimmed);
    if (updated) {
      setSessions((prev) =>
        prev.map((item) => (item.sessionId === session.sessionId ? updated : item)),
      );
    }
  };

  const handleConfirmDelete = async (session: SessionSummary): Promise<void> => {
    if (busyId) return;
    setBusyId(session.sessionId);
    const ok = await ctrl.deleteSessionPermanently(session.sessionId);
    setBusyId(null);
    setConfirmDeleteId(null);
    if (ok) {
      setSessions((prev) => prev.filter((item) => item.sessionId !== session.sessionId));
    }
  };

  return (
    <div className="flex max-h-[80vh] flex-col">
      <header className="flex items-center justify-between border-b border-line px-4 py-3">
        <div className="flex items-center gap-2">
          <ArchiveIcon size={16} className="text-muted" />
          <h2 className="text-sm font-semibold text-fg">Archived threads</h2>
          {!loading ? (
            <span className="rounded-full bg-active px-2 py-0.5 text-2xs font-medium tabular-nums text-muted">
              {filteredSessions.length}
            </span>
          ) : null}
        </div>
        <IconButton size="xs" label="Close archived threads" onClick={() => ctrl.setArchivedThreadsOpen(false)}>
          <XIcon size={15} />
        </IconButton>
      </header>

      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
        <div className="flex min-w-[160px] flex-1 items-center gap-2 rounded-lg border border-line/80 bg-sunken px-2.5 py-1.5 shadow-[var(--rim-top)]">
          <MagnifyingGlassIcon size={14} className="shrink-0 text-subtle" />
          <input
            autoFocus
            type="text"
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
            placeholder="Search archived threads…"
            aria-label="Search archived threads"
            className="min-w-0 flex-1 bg-transparent text-sm text-fg outline-none placeholder:text-subtle"
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="text-xs text-subtle hover:text-fg"
              aria-label="Clear search"
            >
              Clear
            </button>
          ) : null}
        </div>

        {projectOptions.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Filter by project">
            <button
              type="button"
              onClick={() => setProjectFilter(null)}
              className={cn(
                "rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
                projectFilter === null ? "bg-active text-fg shadow-[var(--rim-top)]" : "text-muted hover:bg-hover hover:text-fg",
              )}
            >
              All projects
            </button>
            {projectOptions.map((opt) => (
              <button
                key={opt.cwd}
                type="button"
                onClick={() => setProjectFilter(projectFilter === opt.cwd ? null : opt.cwd)}
                className={cn(
                  "inline-flex max-w-[160px] items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
                  projectFilter === opt.cwd ? "bg-active text-fg shadow-[var(--rim-top)]" : "text-muted hover:bg-hover hover:text-fg",
                )}
              >
                <FolderIcon size={12} className="shrink-0" />
                <span className="truncate">{opt.label}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>

      <div className="min-h-[14rem] flex-1 overflow-y-auto p-2">
        {loading ? (
          <div className="flex h-40 items-center justify-center gap-2 text-sm text-muted">
            <Spinner size={14} /> Loading archived threads…
          </div>
        ) : filteredSessions.length === 0 ? (
          <div className="flex h-40 flex-col items-center justify-center gap-1 text-center">
            <p className="text-sm font-medium text-fg">
              {sessions.length === 0 ? "No archived threads" : "No archived threads match that filter"}
            </p>
            <p className="text-xs text-muted">
              {sessions.length === 0
                ? "Threads you archive from the sidebar or thread menu are kept here."
                : "Try clearing the search or switching to All projects."}
            </p>
          </div>
        ) : (
          <ul className="flex flex-col gap-0.5 list-none p-0 m-0">
            {filteredSessions.map((sess) => {
              const proj = projectForCwd(projects, sess.cwd);
              const folder = proj?.folders.find((f) => f.cwd === sess.cwd);
              const folderLabel =
                proj && folder && folder.cwd !== proj.cwd
                  ? `${proj.displayName} / ${folder.displayName}`
                  : (sess.scope === "general" ? "General" : proj?.displayName ?? basename(sess.cwd));
              const isRenaming = renamingId === sess.sessionId;
              const isConfirmingDelete = confirmDeleteId === sess.sessionId;
              const isRowBusy = busyId === sess.sessionId;

              return (
                <li
                  key={sess.sessionId}
                  className="group flex items-center gap-2.5 rounded-lg px-3 py-2 transition-colors hover:bg-hover"
                >
                  <div className="min-w-0 flex-1">
                    {isRenaming ? (
                      <input
                        autoFocus
                        type="text"
                        value={renameText}
                        aria-label="Rename archived thread"
                        onFocus={(e) => e.currentTarget.select()}
                        onChange={(e) => setRenameText(e.currentTarget.value)}
                        onBlur={() => void commitRename(sess, false)}
                        onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void commitRename(sess, false);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            void commitRename(sess, true);
                          }
                        }}
                        className="h-7 w-full rounded-md bg-raised px-2 text-sm text-fg outline-none shadow-[0_0_0_1.5px_var(--focus-ring)]"
                      />
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleRestore(sess, true)}
                        disabled={isRowBusy}
                        className="block max-w-full truncate text-left text-sm font-medium text-fg hover:underline"
                      >
                        {sess.title}
                      </button>
                    )}
                    <div className="mt-0.5 flex items-center gap-2 text-xs text-subtle">
                      <span className="truncate" title={sess.cwd}>
                        {folderLabel}
                      </span>
                      <span>·</span>
                      <span className="shrink-0 tabular-nums">{relativeTime(sess.activityAt, now)}</span>
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                    {isConfirmingDelete ? (
                      <>
                        <Button
                          size="sm"
                          variant="danger"
                          loading={isRowBusy}
                          onClick={() => void handleConfirmDelete(sess)}
                        >
                          Confirm delete
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={isRowBusy}
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          Cancel
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={isRowBusy}
                          onClick={() => void handleRestore(sess, true)}
                        >
                          Open
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={isRowBusy}
                          onClick={() => void handleRestore(sess, false)}
                        >
                          <ArrowUUpLeftIcon size={13} /> Restore
                        </Button>
                        <IconButton
                          size="xs"
                          label={`Rename ${sess.title}`}
                          disabled={isRowBusy}
                          onClick={() => {
                            renameSettledIdRef.current = null;
                            setRenameText(sess.title);
                            setRenamingId(sess.sessionId);
                          }}
                        >
                          <PencilSimpleIcon size={14} />
                        </IconButton>
                        <IconButton
                          size="xs"
                          label={`Delete ${sess.title} permanently`}
                          disabled={isRowBusy}
                          onClick={() => setConfirmDeleteId(sess.sessionId)}
                          className="text-subtle hover:text-danger-text"
                        >
                          <TrashIcon size={14} />
                        </IconButton>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
