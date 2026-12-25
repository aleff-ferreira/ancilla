import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  ArrowElbowLeftUpIcon,
  ArrowLeftIcon,
  CloudArrowDownIcon,
  CloudIcon,
  FolderIcon,
  FolderPlusIcon,
  LinkIcon,
  LockIcon,
  PlugsIcon,
  TerminalWindowIcon,
} from "../ui/icons.js";
import { useApp, useController } from "../../app/context.js";
import { errorMessage } from "../../client.js";
import { basename } from "../../model/format.js";
import {
  cloneUrl,
  driveFolderUrl,
  isFullPath,
  parentFolder,
  parseDriveFolderId,
  repoName,
  sameFolder,
  splitBrowsePath,
  withTrailingSeparator,
} from "../../model/paths.js";
import type { AddProjectOpenState, AddProjectSource } from "../../model/store.js";
import type {
  CloudRootEntry,
  DirectoryListing,
  GitHubRepoEntry,
  GoogleDriveFolderEntry,
} from "../../types.js";
import { Modal } from "../ui/overlays.js";
import { Button, Kbd, MOD, Spinner, cn } from "../ui/primitives.js";
import { GlideList } from "../ui/GlideList.js";

type RemoteProvider = "git" | "github";

export type WizardTargetMode =
  | { kind: "project"; initialSource?: AddProjectSource }
  | { kind: "folder"; folderFor: string; initialSource?: AddProjectSource }
  | { kind: "repoint"; repointFor: string; projectCwd: string; initialSource?: AddProjectSource }
  | { kind: "moveSession"; moveSessionId: string; initialSource?: AddProjectSource };

type ProjectDialogStep =
  | { type: "sources" }
  | { type: "browse"; startingPath?: string }
  | { type: "cloudRoots" }
  | { type: "gdrive"; initialInput?: string }
  | { type: "remote"; provider: RemoteProvider }
  | { type: "destination"; targetUrl: string; repoFolderName: string };

const FIELD_INPUT_STYLE =
  "h-11 flex-1 min-w-0 bg-transparent text-[15px] text-fg outline-none placeholder:text-subtle";

export function resolveWizardTarget(openState: AddProjectOpenState): WizardTargetMode | null {
  if (!openState) return null;
  if (openState === true) return { kind: "project" };
  if ("folderFor" in openState) {
    return { kind: "folder", folderFor: openState.folderFor, initialSource: openState.initialSource };
  }
  if ("repointFor" in openState) {
    return {
      kind: "repoint",
      repointFor: openState.repointFor,
      projectCwd: openState.projectCwd,
      initialSource: openState.initialSource,
    };
  }
  return {
    kind: "moveSession",
    moveSessionId: openState.moveSessionId,
    initialSource: openState.initialSource,
  };
}

function initialStepForSource(source?: AddProjectSource): ProjectDialogStep {
  if (source === "local") return { type: "browse" };
  if (source === "cloud") return { type: "cloudRoots" };
  if (source === "gdrive") return { type: "gdrive" };
  if (source === "github") return { type: "remote", provider: "github" };
  if (source === "git") return { type: "remote", provider: "git" };
  return { type: "sources" };
}

export function AddProjectDialog(): JSX.Element {
  const ctrl = useController();
  const modalFlag = useApp((state) => state.addProjectOpen);
  const projects = useApp((state) => state.projects);
  const sessions = useApp((state) => state.sessions);
  const target = resolveWizardTarget(modalFlag);
  const isOpen = target !== null;

  const dialogTitle = useMemo(() => {
    if (!target) return "Add a project";
    if (target.kind === "folder") {
      const proj = projects.find((p) => p.cwd === target.folderFor);
      return `Add a folder to ${proj?.displayName ?? basename(target.folderFor)}`;
    }
    if (target.kind === "repoint") {
      const proj = projects.find((p) => p.cwd === target.projectCwd);
      const folder = proj?.folders.find((f) => f.cwd === target.repointFor);
      return `Change folder for ${folder?.displayName ?? proj?.displayName ?? basename(target.repointFor)}`;
    }
    if (target.kind === "moveSession") {
      const sess = sessions[target.moveSessionId];
      return sess ? `Move “${sess.title}” to folder` : "Move thread to folder";
    }
    return "Add a project";
  }, [target, projects, sessions]);

  return (
    <Modal
      open={isOpen}
      onOpenChange={(next) => ctrl.setAddProjectOpen(next)}
      title={dialogTitle}
      className="top-[10vh] w-[min(640px,calc(100vw-32px))] overflow-hidden"
      hideTitle
      bare
    >
      {target ? <ProjectWizardOrchestrator target={target} title={dialogTitle} /> : null}
    </Modal>
  );
}

interface ProjectWizardOrchestratorProps {
  target: WizardTargetMode;
  title: string;
}

export function ProjectWizardOrchestrator({ target, title }: ProjectWizardOrchestratorProps): JSX.Element {
  const ctrl = useController();
  const currentProjects = useApp((state) => state.projects);
  const sessions = useApp((state) => state.sessions);

  const [activeStep, setActiveStep] = useState<ProjectDialogStep>(() =>
    initialStepForSource(target.initialSource),
  );

  const [initialBaseDirectory] = useState(() => {
    if (target.kind === "folder") return parentFolder(target.folderFor) ?? "~/";
    if (target.kind === "repoint") return parentFolder(target.repointFor) ?? "~/";
    if (target.kind === "moveSession") {
      const sessCwd = sessions[target.moveSessionId]?.cwd;
      if (sessCwd) return parentFolder(sessCwd) ?? "~/";
    }
    if (currentProjects.length > 0 && currentProjects[0]?.cwd) {
      return parentFolder(currentProjects[0].cwd) ?? "~/";
    }
    return "~/";
  });

  const subtitle = useMemo(() => {
    if (target.kind === "repoint") return `Current path: ${target.repointFor}`;
    if (target.kind === "folder") return `Grouped under ${target.folderFor}`;
    if (target.kind === "moveSession") {
      const sess = sessions[target.moveSessionId];
      return sess ? `Currently in ${sess.cwd}` : null;
    }
    return null;
  }, [target, sessions]);

  const executeDriveSync = async (folderIdOrUrl: string): Promise<void> => {
    if (target.kind === "moveSession") {
      await ctrl.syncGoogleDriveFolder({ folderIdOrUrl, moveSessionId: target.moveSessionId });
      return;
    }
    if (target.kind === "repoint") {
      await ctrl.syncGoogleDriveFolder({ folderIdOrUrl, repointCwd: target.repointFor });
      return;
    }
    if (target.kind === "folder") {
      await ctrl.syncGoogleDriveFolder({ folderIdOrUrl, attachToCwd: target.folderFor });
      return;
    }
    await ctrl.syncGoogleDriveFolder({ folderIdOrUrl });
  };

  const launchCloneFlow = (gitUrl: string): void => {
    setActiveStep({
      type: "destination",
      targetUrl: gitUrl,
      repoFolderName: repoName(gitUrl),
    });
  };

  if (activeStep.type === "sources") {
    return (
      <SourceSelectionStep
        title={title}
        subtitle={subtitle}
        onSelectSource={(sourceKey) => {
          if (sourceKey === "local") {
            setActiveStep({ type: "browse" });
          } else if (sourceKey === "cloud") {
            setActiveStep({ type: "cloudRoots" });
          } else if (sourceKey === "gdrive") {
            setActiveStep({ type: "gdrive" });
          } else {
            setActiveStep({ type: "remote", provider: sourceKey });
          }
        }}
        onDirectPath={(folderPath) => setActiveStep({ type: "browse", startingPath: folderPath })}
        onStartClone={launchCloneFlow}
        onStartDriveSync={(driveInput) => setActiveStep({ type: "gdrive", initialInput: driveInput })}
      />
    );
  }

  if (activeStep.type === "cloudRoots") {
    return (
      <CloudRootsStep
        title={title}
        onNavigateBack={() => setActiveStep({ type: "sources" })}
        onOpenRoot={(rootPath) =>
          setActiveStep({
            type: "browse",
            startingPath: withTrailingSeparator(rootPath, rootPath.includes("\\") ? "\\" : "/"),
          })
        }
        onOpenLocal={() => setActiveStep({ type: "browse" })}
        onOpenGoogleDrive={() => setActiveStep({ type: "gdrive" })}
      />
    );
  }

  if (activeStep.type === "gdrive") {
    return (
      <GoogleDriveStep
        title={title}
        initialInput={activeStep.initialInput}
        onNavigateBack={() => setActiveStep({ type: "sources" })}
        onSyncFolder={(folderIdOrUrl) => void executeDriveSync(folderIdOrUrl)}
      />
    );
  }

  if (activeStep.type === "remote") {
    return (
      <RemoteRepositoryStep
        provider={activeStep.provider}
        onNavigateBack={() => setActiveStep({ type: "sources" })}
        onProceedWithUrl={launchCloneFlow}
      />
    );
  }

  if (activeStep.type === "destination") {
    return (
      <DirectoryBrowserView
        key="destination"
        title={title}
        target={target}
        initialPath={`${initialBaseDirectory}${activeStep.repoFolderName}`}
        cloneSourceUrl={activeStep.targetUrl}
        onNavigateBack={() => setActiveStep({ type: "sources" })}
      />
    );
  }

  return (
    <DirectoryBrowserView
      key={`browse:${activeStep.startingPath ?? "default"}`}
      title={title}
      target={target}
      initialPath={activeStep.startingPath ?? initialBaseDirectory}
      cloneSourceUrl={null}
      onNavigateBack={() => setActiveStep({ type: "sources" })}
    />
  );
}

function GitHubLogoIcon(): JSX.Element {
  return (
    <svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor" aria-hidden="true" className="shrink-0">
      <path d="M12 .5C5.73.5.5 5.73.5 12a11.5 11.5 0 0 0 7.86 10.92c.58.1.79-.25.79-.56v-2c-3.2.7-3.88-1.37-3.88-1.37-.52-1.33-1.28-1.68-1.28-1.68-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.2 1.77 1.2 1.03 1.76 2.7 1.25 3.36.96.1-.75.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.68 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.04 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.58.23 2.75.11 3.04.74.81 1.19 1.83 1.19 3.09 0 4.41-2.69 5.39-5.25 5.67.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.73 18.27.5 12 .5Z" />
    </svg>
  );
}

function GoogleDriveLogoIcon(): JSX.Element {
  return <CloudArrowDownIcon size={17} className="shrink-0" />;
}

interface SourceOptionDescriptor {
  id: "local" | "cloud" | "gdrive" | RemoteProvider;
  label: string;
  description: string;
  icon: ReactNode;
}

const KNOWN_SOURCES: readonly SourceOptionDescriptor[] = [
  {
    id: "local",
    label: "Local folder",
    description: "Browse a folder on disk or create a new folder",
    icon: <FolderPlusIcon size={17} />,
  },
  {
    id: "cloud",
    label: "Synced cloud drives & WSL",
    description: "Browse OneDrive, Google Drive Desktop, Dropbox, iCloud, or WSL folders",
    icon: <CloudIcon size={17} />,
  },
  {
    id: "gdrive",
    label: "Google Drive folder",
    description: "Browse your connected Google Drive or paste a Drive folder link to sync",
    icon: <GoogleDriveLogoIcon />,
  },
  {
    id: "github",
    label: "GitHub repository",
    description: "Pick from your connected GitHub repositories or type owner/repo",
    icon: <GitHubLogoIcon />,
  },
  {
    id: "git",
    label: "Git URL",
    description: "Clone from any HTTPS or SSH repository URL",
    icon: <LinkIcon size={17} />,
  },
];

interface SourceSelectionStepProps {
  title: string;
  subtitle: string | null;
  onSelectSource: (sourceId: "local" | "cloud" | "gdrive" | RemoteProvider) => void;
  onDirectPath: (path: string) => void;
  onStartClone: (url: string) => void;
  onStartDriveSync: (driveInput: string) => void;
}

function SourceSelectionStep({
  title,
  subtitle,
  onSelectSource,
  onDirectPath,
  onStartClone,
  onStartDriveSync,
}: SourceSelectionStepProps): JSX.Element {
  const ctrl = useController();
  const isWindows = useApp((state) => state.env?.platform === "win32");
  const [typedQuery, setTypedQuery] = useState("");
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [cloudRoots, setCloudRoots] = useState<CloudRootEntry[]>([]);
  const optionListId = useId();

  useEffect(() => {
    let mounted = true;
    void ctrl.listCloudRoots().then((roots) => {
      if (mounted) setCloudRoots(roots);
    });
    return () => {
      mounted = false;
    };
  }, [ctrl]);

  const trimmedQuery = typedQuery.trim();
  const detectedDriveId = trimmedQuery ? driveFolderUrl(trimmedQuery) : null;
  const detectedClone = trimmedQuery && !detectedDriveId ? cloneUrl(trimmedQuery) : null;

  interface SelectionRow {
    id: string;
    label: string;
    description: string;
    icon: ReactNode;
    activate: () => void;
  }

  const selectionRows: SelectionRow[] = useMemo(() => {
    if (detectedDriveId) {
      return [
        {
          id: "drive-link",
          label: `Sync Google Drive folder (${detectedDriveId})`,
          description: "Download this Google Drive folder into your workspace",
          icon: <GoogleDriveLogoIcon />,
          activate: () => onStartDriveSync(trimmedQuery),
        },
      ];
    }
    if (detectedClone) {
      return [
        {
          id: "clone",
          label: `Clone ${detectedClone}`,
          description: "Next, pick where to clone it",
          icon: <LinkIcon size={17} />,
          activate: () => onStartClone(detectedClone),
        },
      ];
    }

    const baseRows: SelectionRow[] = KNOWN_SOURCES.map((src) => ({
      id: src.id,
      label: src.label,
      description: src.description,
      icon: src.icon,
      activate: () => onSelectSource(src.id),
    }));

    const rootRows: SelectionRow[] = cloudRoots.slice(0, 4).map((root) => ({
      id: `root-${root.id}`,
      label: root.label,
      description: root.path,
      icon: root.kind === "wsl" ? <TerminalWindowIcon size={17} /> : <CloudIcon size={17} />,
      activate: () =>
        onDirectPath(withTrailingSeparator(root.path, root.path.includes("\\") ? "\\" : "/")),
    }));

    return [...baseRows, ...rootRows];
  }, [detectedDriveId, detectedClone, cloudRoots, trimmedQuery, onSelectSource, onDirectPath, onStartClone, onStartDriveSync]);

  const boundedIndex = Math.max(0, Math.min(focusedIndex, selectionRows.length - 1));

  const handleInputKeyDown = (evt: KeyboardEvent<HTMLInputElement>): void => {
    if (evt.key === "ArrowDown") {
      evt.preventDefault();
      setFocusedIndex(Math.min(selectionRows.length - 1, boundedIndex + 1));
    } else if (evt.key === "ArrowUp") {
      evt.preventDefault();
      setFocusedIndex(Math.max(0, boundedIndex - 1));
    } else if (evt.key === "Enter") {
      evt.preventDefault();
      selectionRows[boundedIndex]?.activate();
    }
  };

  const placeholderLabel = isWindows
    ? "Type D:\\Projects, paste a Git URL, or paste a Google Drive link"
    : "Type ~/code, paste a Git URL, or paste a Google Drive link";

  return (
    <>
      <ContextBanner title={title} subtitle={subtitle} />
      <DialogHeader icon={<FolderPlusIcon size={17} />}>
        <input
          autoFocus
          value={typedQuery}
          spellCheck={false}
          autoComplete="off"
          placeholder={placeholderLabel}
          aria-label="Folder path, Git URL, or Google Drive link"
          role="combobox"
          aria-expanded
          aria-controls={optionListId}
          aria-activedescendant={selectionRows[boundedIndex] ? `${optionListId}-${selectionRows[boundedIndex]?.id}` : undefined}
          onChange={(e) => {
            const val = e.currentTarget.value;
            if (isFullPath(val)) {
              onDirectPath(val);
              return;
            }
            setTypedQuery(val);
            setFocusedIndex(0);
          }}
          onKeyDown={handleInputKeyDown}
          className={FIELD_INPUT_STYLE}
        />
      </DialogHeader>

      <section className="max-h-[min(24rem,58vh)] overflow-y-auto p-1.5">
        <p className="px-2.5 pt-1.5 pb-1 text-xs font-medium text-subtle">
          {detectedDriveId ? "Google Drive" : detectedClone ? "Repository" : "Sources"}
        </p>

        <GlideList id={optionListId} role="listbox" aria-label="Sources" className="list-none p-0 m-0">
          {selectionRows.map((rowItem, index) => {
            const isQuickRootHeader = !detectedDriveId && !detectedClone && index === KNOWN_SOURCES.length;
            return (
              <li key={rowItem.id} className="list-none">
                {isQuickRootHeader ? (
                  <p className="px-2.5 pt-2.5 pb-1 text-xs font-medium text-subtle">Detected Cloud &amp; WSL drives</p>
                ) : null}
                <div
                  id={`${optionListId}-${rowItem.id}`}
                  role="option"
                  aria-selected={index === boundedIndex}
                  onMouseMove={() => setFocusedIndex(index)}
                  onClick={rowItem.activate}
                  className={cn(
                    "flex cursor-default items-center gap-3 rounded-lg px-2.5 py-2",
                    index === boundedIndex && "bg-hover",
                  )}
                >
                  <span className="flex size-5 shrink-0 items-center justify-center text-muted">
                    {rowItem.icon}
                  </span>
                  <article className="flex-1 min-w-0">
                    <span className="block truncate text-sm text-fg">{rowItem.label}</span>
                    <span className="block truncate text-xs text-muted">{rowItem.description}</span>
                  </article>
                </div>
              </li>
            );
          })}
        </GlideList>

        {trimmedQuery && !detectedClone && !detectedDriveId && (
          <p className="px-2.5 py-2 text-xs text-muted">
            {isWindows
              ? "Start with a drive like D:\\ or ~/ to browse folders, or paste a Git / Google Drive URL."
              : "Start with / or ~/ to browse folders, or paste a Git / Google Drive URL."}
          </p>
        )}
      </section>

      <DialogFooter
        hints={[
          { label: "Navigate", keys: ["↑", "↓"] },
          { label: "Select", keys: ["Enter"] },
          { label: "Close", keys: ["Esc"] },
        ]}
      />
    </>
  );
}

function ContextBanner({ title, subtitle }: { title: string; subtitle?: string | null }): JSX.Element | null {
  if (title === "Add a project" && !subtitle) return null;
  return (
    <div className="groove-b bg-sunken/60 px-4 py-2">
      <p className="truncate text-xs font-medium text-fg">{title}</p>
      {subtitle ? <p className="truncate font-mono text-2xs text-subtle">{subtitle}</p> : null}
    </div>
  );
}

function CloudRootsStep({
  title,
  onNavigateBack,
  onOpenRoot,
  onOpenLocal,
  onOpenGoogleDrive,
}: {
  title: string;
  onNavigateBack: () => void;
  onOpenRoot: (path: string) => void;
  onOpenLocal: () => void;
  onOpenGoogleDrive: () => void;
}): JSX.Element {
  const ctrl = useController();
  const [roots, setRoots] = useState<CloudRootEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const headerFocusRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    headerFocusRef.current?.focus();
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    void ctrl.listCloudRoots().then((found) => {
      if (active) {
        setRoots(found);
        setLoading(false);
      }
    });
    return () => {
      active = false;
    };
  }, [ctrl]);

  const boundedIdx = Math.max(0, Math.min(selectedIdx, Math.max(0, roots.length - 1)));

  return (
    <>
      <ContextBanner title={title} />
      <DialogHeader onBack={onNavigateBack}>
        <div
          ref={headerFocusRef}
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setSelectedIdx((prev) => Math.min(roots.length - 1, prev + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setSelectedIdx((prev) => Math.max(0, prev - 1));
            } else if (e.key === "Enter" && roots[boundedIdx]) {
              e.preventDefault();
              onOpenRoot(roots[boundedIdx]!.path);
            } else if (e.key === "Backspace") {
              e.preventDefault();
              onNavigateBack();
            }
          }}
          className="flex flex-1 items-center text-sm font-medium text-fg outline-none"
        >
          Synced cloud drives &amp; WSL folders
        </div>
      </DialogHeader>

      <section className="h-[min(22rem,55vh)] overflow-y-auto p-2">
        {loading ? (
          <div className="flex h-36 items-center justify-center gap-2 text-sm text-muted">
            <Spinner size={14} /> Scanning cloud drives and WSL mounts…
          </div>
        ) : roots.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
            <CloudIcon size={24} className="text-subtle" />
            <div>
              <p className="text-sm font-medium text-fg">No synced cloud folders detected on disk</p>
              <p className="mt-1 text-xs leading-relaxed text-muted">
                Desktop sync folders from OneDrive, Google Drive for Desktop, Dropbox, iCloud Drive, Box, Nextcloud, and WSL appear here automatically when present.
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button size="sm" variant="primary" onClick={onOpenGoogleDrive}>
                <CloudArrowDownIcon size={14} /> Sync from Google Drive
              </Button>
              <Button size="sm" variant="ghost" onClick={onOpenLocal}>
                <FolderIcon size={14} /> Browse local disk
              </Button>
            </div>
          </div>
        ) : (
          <GlideList role="listbox" aria-label="Cloud and WSL drives" className="flex flex-col gap-0.5 list-none p-0 m-0">
            {roots.map((root, idx) => (
              <li
                key={root.id}
                role="option"
                aria-selected={idx === boundedIdx}
                onMouseMove={() => setSelectedIdx(idx)}
                onClick={() => onOpenRoot(root.path)}
                className={cn(
                  "flex cursor-default items-center gap-3 rounded-lg px-3 py-2",
                  idx === boundedIdx && "bg-hover",
                )}
              >
                <span className="flex size-5 shrink-0 items-center justify-center text-muted">
                  {root.kind === "wsl" ? <TerminalWindowIcon size={17} /> : <CloudIcon size={17} />}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-fg">{root.label}</p>
                  <p className="truncate font-mono text-xs text-subtle">{root.path}</p>
                </div>
              </li>
            ))}
          </GlideList>
        )}
      </section>

      <DialogFooter
        hints={[
          { label: "Navigate", keys: ["↑", "↓"] },
          { label: "Browse drive", keys: ["Enter"] },
          { label: "Back", keys: ["Backspace"] },
          { label: "Close", keys: ["Esc"] },
        ]}
      />
    </>
  );
}

export function GoogleDriveStep({
  title,
  initialInput,
  initialListing,
  onNavigateBack,
  onSyncFolder,
}: {
  title: string;
  initialInput?: string;
  initialListing?: { connected: boolean; folders: GoogleDriveFolderEntry[]; error: string | null };
  onNavigateBack: () => void;
  onSyncFolder: (folderIdOrUrl: string) => void;
}): JSX.Element {
  const ctrl = useController();
  const isSyncBusy = useApp((s) => Boolean(s.busy["syncCloudFolder"]));

  const [inputValue, setInputValue] = useState(initialInput ?? "");
  const [parentStack, setParentStack] = useState<Array<{ id: string; name: string }>>([]);
  const [folders, setFolders] = useState<GoogleDriveFolderEntry[]>(() => initialListing?.folders ?? []);
  const [connected, setConnected] = useState<boolean | null>(() =>
    initialListing !== undefined ? initialListing.connected : null,
  );
  const [error, setError] = useState<string | null>(() => initialListing?.error ?? null);
  const [loading, setLoading] = useState(() => initialListing === undefined);
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null);
  const [focusedFolderIdx, setFocusedFolderIdx] = useState(0);

  const currentParent = parentStack[parentStack.length - 1] ?? null;
  const directFolderId = parseDriveFolderId(inputValue);
  const isUrlInput = Boolean(driveFolderUrl(inputValue));

  useEffect(() => {
    let active = true;
    const searchQ = !isUrlInput ? inputValue.trim() : "";
    setLoading(true);
    setError(null);

    const timer = setTimeout(() => {
      ctrl
        .listGoogleDriveFolders({
          parentId: searchQ ? undefined : currentParent?.id,
          q: searchQ || undefined,
        })
        .then((res) => {
          if (!active) return;
          setConnected(res.connected);
          setFolders(res.folders);
          setFocusedFolderIdx(0);
          setError(res.error);
          setLoading(false);
        })
        .catch((err) => {
          if (!active) return;
          setError(errorMessage(err));
          setLoading(false);
        });
    }, searchQ ? 180 : 0);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [ctrl, currentParent?.id, inputValue, isUrlInput]);

  const boundedFolderIdx = Math.max(0, Math.min(focusedFolderIdx, Math.max(0, folders.length - 1)));
  const highlightedFolder = !isUrlInput && connected && folders.length > 0 ? (folders[boundedFolderIdx] ?? null) : null;
  const effectiveTargetId =
    selectedFolderId ??
    (isUrlInput ? directFolderId : highlightedFolder?.id ?? directFolderId);

  const triggerSync = (): void => {
    if (isSyncBusy || !effectiveTargetId) return;
    onSyncFolder(effectiveTargetId);
  };

  return (
    <>
      <ContextBanner title={title} />
      <DialogHeader
        onBack={onNavigateBack}
        action={
          <ActionButton
            label="Sync folder"
            keys={["Enter"]}
            busy={isSyncBusy}
            disabled={!effectiveTargetId}
            onClick={triggerSync}
          />
        }
      >
        <input
          autoFocus
          value={inputValue}
          spellCheck={false}
          autoComplete="off"
          aria-label="Google Drive folder URL or search"
          placeholder="Search Drive folders or paste a drive.google.com/drive/folders/… link"
          onChange={(e) => {
            setInputValue(e.currentTarget.value);
            setSelectedFolderId(null);
            setFocusedFolderIdx(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" && folders.length > 0 && !isUrlInput) {
              e.preventDefault();
              const nextIdx = Math.min(folders.length - 1, boundedFolderIdx + 1);
              setFocusedFolderIdx(nextIdx);
              setSelectedFolderId(folders[nextIdx]?.id ?? null);
            } else if (e.key === "ArrowUp" && folders.length > 0 && !isUrlInput) {
              e.preventDefault();
              const prevIdx = Math.max(0, boundedFolderIdx - 1);
              setFocusedFolderIdx(prevIdx);
              setSelectedFolderId(folders[prevIdx]?.id ?? null);
            } else if (e.key === "Enter") {
              e.preventDefault();
              triggerSync();
            } else if (e.key === "Backspace" && inputValue === "") {
              e.preventDefault();
              if (parentStack.length > 0) {
                setParentStack((prev) => prev.slice(0, -1));
              } else {
                onNavigateBack();
              }
            }
          }}
          className={FIELD_INPUT_STYLE}
        />
      </DialogHeader>

      <section className="h-[min(22rem,55vh)] overflow-y-auto p-2.5">
        {connected === false ? (
          <div className="mb-3 rounded-xl border border-transparent bg-sunken/70 p-4 shadow-well">
            <p className="text-sm font-medium text-fg">Connect Google Drive to browse and sync folders</p>
            <p className="mt-1 text-xs leading-relaxed text-muted">
              {error ?? "Sign in with Google Drive in Assistant → Connectors so Ancilla can list and download your Drive folders directly."}
            </p>
            <div className="mt-3">
              <Button size="sm" variant="primary" onClick={() => ctrl.openConnectors()}>
                <PlugsIcon size={14} /> Connect Google Drive in Connectors
              </Button>
            </div>
          </div>
        ) : null}

        {isUrlInput && directFolderId ? (
          <div className="mb-2.5 flex items-center justify-between gap-2 rounded-lg border border-transparent bg-sunken/70 px-3 py-2 text-xs shadow-well">
            <span className="truncate text-fg">
              Ready to sync Google Drive folder <strong className="font-mono">{directFolderId}</strong>
            </span>
            <Button size="sm" variant="primary" loading={isSyncBusy} onClick={triggerSync}>
              Sync folder
            </Button>
          </div>
        ) : null}

        {parentStack.length > 0 ? (
          <div className="mb-1.5 flex items-center gap-1.5 px-2 text-xs text-muted">
            <button
              type="button"
              onClick={() => setParentStack([])}
              className="hover:text-fg hover:underline"
            >
              All folders
            </button>
            {parentStack.map((crumb, i) => (
              <span key={crumb.id} className="inline-flex items-center gap-1.5">
                <span>/</span>
                <button
                  type="button"
                  onClick={() => setParentStack((prev) => prev.slice(0, i + 1))}
                  className="max-w-[140px] truncate font-medium text-fg hover:underline"
                >
                  {crumb.name}
                </button>
              </span>
            ))}
          </div>
        ) : null}

        {loading ? (
          <div className="flex h-32 items-center justify-center gap-2 text-sm text-muted">
            <Spinner size={14} /> Loading Google Drive folders…
          </div>
        ) : error && connected !== false ? (
          <p className="px-2 py-3 text-sm text-danger-text">{error}</p>
        ) : connected && folders.length === 0 ? (
          <p className="px-2 py-4 text-sm text-muted">
            {inputValue.trim()
              ? isUrlInput
                ? `Ready to sync folder ID ${directFolderId}. Press Enter or click Sync folder.`
                : "No Google Drive folders match that search."
              : "No folders found here."}
          </p>
        ) : connected ? (
          <GlideList role="listbox" aria-label="Google Drive folders" className="flex flex-col gap-0.5 list-none p-0 m-0">
            {folders.map((folder, idx) => {
              const isSelected = selectedFolderId ? selectedFolderId === folder.id : (!isUrlInput && idx === boundedFolderIdx);
              return (
                <li
                  key={folder.id}
                  role="option"
                  aria-selected={isSelected}
                  onMouseMove={() => setFocusedFolderIdx(idx)}
                  onClick={() => {
                    setFocusedFolderIdx(idx);
                    setSelectedFolderId(folder.id);
                  }}
                  onDoubleClick={() => {
                    setSelectedFolderId(null);
                    setInputValue("");
                    setParentStack((prev) => [...prev, { id: folder.id, name: folder.name }]);
                  }}
                  className={cn(
                    "flex cursor-default items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-sm",
                    isSelected ? "bg-active text-fg" : "text-fg hover:bg-hover",
                  )}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <FolderIcon size={16} className="shrink-0 text-muted" />
                    <span className="truncate font-medium">{folder.name}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedFolderId(null);
                        setInputValue("");
                        setParentStack((prev) => [...prev, { id: folder.id, name: folder.name }]);
                      }}
                      className="rounded px-2 py-0.5 text-xs text-muted hover:bg-raised hover:text-fg"
                    >
                      Open
                    </button>
                    <button
                      type="button"
                      disabled={isSyncBusy}
                      onClick={(e) => {
                        e.stopPropagation();
                        onSyncFolder(folder.id);
                      }}
                      className="rounded bg-raised px-2 py-0.5 text-xs font-medium text-fg shadow-btn hover:bg-hover"
                    >
                      Sync
                    </button>
                  </div>
                </li>
              );
            })}
          </GlideList>
        ) : null}
      </section>

      <DialogFooter
        hints={[
          { label: "Sync selected", keys: ["Enter"] },
          { label: "Back", keys: ["Backspace"] },
          { label: "Close", keys: ["Esc"] },
        ]}
      />
    </>
  );
}

interface RemoteRepositoryStepProps {
  provider: RemoteProvider;
  onNavigateBack: () => void;
  onProceedWithUrl: (url: string) => void;
}

function RemoteRepositoryStep({
  provider,
  onNavigateBack,
  onProceedWithUrl,
}: RemoteRepositoryStepProps): JSX.Element {
  const ctrl = useController();
  const [gitAddress, setGitAddress] = useState("");
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);
  const [repos, setRepos] = useState<GitHubRepoEntry[]>([]);
  const [githubConnected, setGithubConnected] = useState<boolean | null>(null);
  const [loadingRepos, setLoadingRepos] = useState(provider === "github");
  const [focusedRepoIdx, setFocusedRepoIdx] = useState(0);

  const normalizedUrl = cloneUrl(gitAddress);
  const isGitHubMode = provider === "github";

  useEffect(() => {
    if (!isGitHubMode) return;
    let active = true;
    setLoadingRepos(true);
    void ctrl.listGitHubRepos().then((res) => {
      if (!active) return;
      setGithubConnected(res.connected);
      setRepos(res.repos);
      setFocusedRepoIdx(0);
      setLoadingRepos(false);
    });
    return () => {
      active = false;
    };
  }, [ctrl, isGitHubMode]);

  const filteredRepos = useMemo(() => {
    if (!isGitHubMode) return [];
    const q = gitAddress.trim().toLowerCase();
    if (!q) return repos;
    return repos.filter(
      (r) => r.fullName.toLowerCase().includes(q) || Boolean(r.description?.toLowerCase().includes(q)),
    );
  }, [isGitHubMode, repos, gitAddress]);

  const boundedRepoIdx = Math.max(0, Math.min(focusedRepoIdx, Math.max(0, filteredRepos.length - 1)));
  const selectedRepo = isGitHubMode && !normalizedUrl ? (filteredRepos[boundedRepoIdx] ?? null) : null;

  const submitAddress = (): void => {
    setHasAttemptedSubmit(true);
    if (normalizedUrl) {
      onProceedWithUrl(normalizedUrl);
    } else if (selectedRepo) {
      onProceedWithUrl(selectedRepo.cloneUrl);
    }
  };

  return (
    <>
      <DialogHeader
        onBack={onNavigateBack}
        action={
          <ActionButton
            label="Continue"
            keys={["Enter"]}
            disabled={!normalizedUrl && !selectedRepo}
            onClick={submitAddress}
          />
        }
      >
        <input
          autoFocus
          value={gitAddress}
          spellCheck={false}
          autoComplete="off"
          aria-label={isGitHubMode ? "GitHub repository" : "Git URL"}
          placeholder={isGitHubMode ? "Filter your GitHub repositories or type owner/repo" : "https://github.com/owner/repo.git"}
          onChange={(e) => {
            setGitAddress(e.currentTarget.value);
            setFocusedRepoIdx(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" && isGitHubMode && filteredRepos.length > 0) {
              e.preventDefault();
              setFocusedRepoIdx((prev) => Math.min(filteredRepos.length - 1, prev + 1));
            } else if (e.key === "ArrowUp" && isGitHubMode && filteredRepos.length > 0) {
              e.preventDefault();
              setFocusedRepoIdx((prev) => Math.max(0, prev - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              submitAddress();
            } else if (e.key === "Backspace" && gitAddress === "") {
              e.preventDefault();
              onNavigateBack();
            }
          }}
          className={FIELD_INPUT_STYLE}
        />
      </DialogHeader>

      <main className="max-h-[min(22rem,55vh)] overflow-y-auto px-4 py-4 text-sm">
        {hasAttemptedSubmit && !normalizedUrl && !selectedRepo ? (
          <p className="mb-2 text-danger-text">
            {isGitHubMode
              ? "Type the repository in owner/repo format or select a repository below."
              : "That does not look like a Git URL or owner/repo format."}
          </p>
        ) : (
          <p className="leading-relaxed text-muted">
            {isGitHubMode
              ? "Pick one of your connected GitHub repositories below, or type any owner/repo."
              : "Paste an HTTPS or SSH repository URL, or owner/repo, then choose where to clone."}
          </p>
        )}
        {normalizedUrl && (
          <p className="mt-1.5 truncate font-mono text-xs text-subtle">{normalizedUrl}</p>
        )}

        {isGitHubMode ? (
          <div className="mt-3">
            {loadingRepos ? (
              <div className="flex items-center gap-2 py-3 text-xs text-muted">
                <Spinner size={12} /> Loading connected GitHub repositories…
              </div>
            ) : githubConnected && filteredRepos.length > 0 ? (
              <GlideList role="listbox" aria-label="Connected GitHub repositories" className="flex flex-col gap-0.5 list-none p-0 m-0">
                {filteredRepos.map((repo, idx) => {
                  const isRepoSelected = !normalizedUrl && idx === boundedRepoIdx;
                  return (
                  <li
                    key={repo.fullName}
                    role="option"
                    aria-selected={isRepoSelected}
                    onMouseMove={() => setFocusedRepoIdx(idx)}
                    onClick={() => onProceedWithUrl(repo.cloneUrl)}
                    className={cn(
                      "flex cursor-default items-center justify-between gap-3 rounded-lg px-2.5 py-2",
                      isRepoSelected ? "bg-hover" : "hover:bg-hover",
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <GitHubLogoIcon />
                        <span className="truncate font-medium text-fg">{repo.fullName}</span>
                        {repo.private ? <LockIcon size={12} className="shrink-0 text-subtle" aria-label="Private" /> : null}
                      </div>
                      {repo.description ? (
                        <p className="mt-0.5 truncate text-xs text-muted">{repo.description}</p>
                      ) : null}
                    </div>
                    <span className="shrink-0 text-xs font-medium text-brand-text">Clone</span>
                  </li>
                  );
                })}
              </GlideList>
            ) : githubConnected === false ? (
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-transparent bg-sunken/60 px-3 py-2.5 text-xs text-muted shadow-well">
                <span>Connect GitHub in Connectors to browse your repositories directly.</span>
                <Button size="sm" variant="ghost" onClick={() => ctrl.openConnectors()}>
                  <PlugsIcon size={13} /> Connect GitHub
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </main>

      <DialogFooter
        hints={[
          { label: "Continue", keys: ["Enter"] },
          { label: "Back", keys: ["Backspace"] },
          { label: "Close", keys: ["Esc"] },
        ]}
      />
    </>
  );
}

type BrowserRowItem = { kind: "up"; path: string } | { kind: "folder"; name: string };

function useDirectoryListing(
  directory: string,
): { data: DirectoryListing | null; error: string | null; loading: boolean } {
  const ctrl = useController();
  const folderCache = useRef(new Map<string, DirectoryListing>());
  const [fsState, setFsState] = useState<{
    queryKey: string;
    data: DirectoryListing | null;
    error: string | null;
  }>({
    queryKey: "",
    data: null,
    error: null,
  });

  useEffect(() => {
    if (!directory) return;

    const hit = folderCache.current.get(directory);
    if (hit) {
      setFsState({ queryKey: directory, data: hit, error: null });
      return;
    }

    let activeFetch = true;
    ctrl.listDirectory(directory).then(
      (res) => {
        folderCache.current.set(directory, res);
        if (activeFetch) setFsState({ queryKey: directory, data: res, error: null });
      },
      (err: unknown) => {
        if (activeFetch) setFsState({ queryKey: directory, data: null, error: errorMessage(err) });
      },
    );

    return () => {
      activeFetch = false;
    };
  }, [directory, ctrl]);

  const isCurrentKey = fsState.queryKey === directory;
  return {
    data: isCurrentKey ? fsState.data : null,
    error: isCurrentKey ? fsState.error : null,
    loading: Boolean(directory) && !isCurrentKey,
  };
}

interface DirectoryBrowserViewProps {
  title: string;
  target: WizardTargetMode;
  initialPath: string;
  cloneSourceUrl: string | null;
  onNavigateBack?: () => void;
}

function DirectoryBrowserRow({
  row,
  isHighlighted,
  leafPrefix,
  onSelect,
  onHighlight,
  id,
  index,
}: {
  row: BrowserRowItem;
  isHighlighted: boolean;
  leafPrefix: string;
  onSelect: () => void;
  onHighlight: () => void;
  id: string;
  index: number;
}) {
  const isUp = row.kind === "up";
  return (
    <li
      id={id}
      data-index={index}
      role="option"
      aria-selected={isHighlighted}
      onMouseMove={onHighlight}
      onClick={onSelect}
      className={cn(
        "flex h-9 cursor-default items-center gap-3 rounded-lg px-2.5 text-sm text-fg",
        isHighlighted && "bg-hover",
      )}
    >
      {isUp ? (
        <span className="inline-flex items-center gap-3 text-muted">
          <ArrowElbowLeftUpIcon size={16} className="shrink-0" />
          <span>..</span>
        </span>
      ) : (
        <span className="inline-flex min-w-0 items-center gap-3 truncate">
          <FolderIcon size={16} className="shrink-0 text-muted" />
          <span className="truncate">
            <strong className="font-semibold">{row.name.slice(0, leafPrefix.length)}</strong>
            <span>{row.name.slice(leafPrefix.length)}</span>
          </span>
        </span>
      )}
    </li>
  );
}

function DirectoryBrowserView({
  title,
  target,
  initialPath,
  cloneSourceUrl,
  onNavigateBack,
}: DirectoryBrowserViewProps): JSX.Element {
  const ctrl = useController();
  const loadedProjects = useApp((state) => state.projects);
  const targetProjectCwd = target.kind === "folder" ? target.folderFor : null;
  const repointTargetCwd = target.kind === "repoint" ? target.repointFor : null;
  const moveSessionId = target.kind === "moveSession" ? target.moveSessionId : null;

  const targetProject = targetProjectCwd
    ? (loadedProjects.find((p) => p.cwd === targetProjectCwd) ?? null)
    : target.kind === "repoint"
      ? (loadedProjects.find((p) => p.cwd === target.projectCwd) ?? null)
      : null;

  const currentPlatform = useApp((state) => state.env?.platform ?? "");
  const isOperationActive = useApp((state) =>
    Boolean(
      state.busy[cloneSourceUrl ? "cloneProject" : "addProject"] ||
        (moveSessionId ? state.busy[`moveSession:${moveSessionId}`] : false),
    ),
  );

  const [pathInputText, setPathInputText] = useState(initialPath);
  const [selectedRowIdx, setSelectedRowIdx] = useState(-1);
  const listboxElemId = useId();
  const inputDomRef = useRef<HTMLInputElement>(null);
  const listboxDomRef = useRef<HTMLUListElement>(null);
  const isWin = currentPlatform === "win32";

  const { directory, leaf, separator } = splitBrowsePath(pathInputText);
  const isRootValid = isFullPath(pathInputText);
  const listingResponse = useDirectoryListing(isRootValid ? directory : "");
  const activeListing = listingResponse.data;

  const folderRowItems = useMemo<BrowserRowItem[]>(() => {
    if (!activeListing) return [];

    const searchFragment = leaf.toLowerCase();
    const children = activeListing.entries
      .filter((e) => (leaf.startsWith(".") || !e.name.startsWith(".")) && e.name.toLowerCase().startsWith(searchFragment))
      .map((e): BrowserRowItem => ({ kind: "folder", name: e.name }));

    return activeListing.parent && !leaf
      ? [{ kind: "up", path: withTrailingSeparator(activeListing.parent, activeListing.separator) }, ...children]
      : children;
  }, [activeListing, leaf]);

  const resolvedTarget = useMemo(() => {
    if (!activeListing) return null;
    if (!leaf) return { path: activeListing.directory, exists: activeListing.exists };

    const matchingEntry = activeListing.entries.find((e) =>
      isWin ? e.name.toLowerCase() === leaf.toLowerCase() : e.name === leaf,
    );

    return {
      path: withTrailingSeparator(activeListing.directory, activeListing.separator) + (matchingEntry?.name ?? leaf),
      exists: Boolean(matchingEntry),
    };
  }, [activeListing, leaf, isWin]);

  const existingProjectMatch = useMemo(() => {
    if (cloneSourceUrl || !resolvedTarget) return null;
    if (targetProjectCwd) {
      return targetProject && targetProject.folders.some((f) => sameFolder(f.cwd, resolvedTarget.path))
        ? targetProject
        : null;
    }
    if (repointTargetCwd) {
      if (sameFolder(repointTargetCwd, resolvedTarget.path)) return null;
      return targetProject && targetProject.folders.some((f) => sameFolder(f.cwd, resolvedTarget.path))
        ? targetProject
        : null;
    }
    if (moveSessionId) {
      return null;
    }
    return loadedProjects.find((p) => p.folders.some((f) => sameFolder(f.cwd, resolvedTarget.path))) ?? null;
  }, [cloneSourceUrl, resolvedTarget, targetProjectCwd, repointTargetCwd, moveSessionId, targetProject, loadedProjects]);

  useEffect(() => {
    const el = inputDomRef.current;
    if (el) el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  useEffect(() => {
    if (selectedRowIdx >= folderRowItems.length) {
      setSelectedRowIdx(folderRowItems.length - 1);
    }
  }, [folderRowItems.length, selectedRowIdx]);

  useEffect(() => {
    if (selectedRowIdx >= 0) {
      listboxDomRef.current
        ?.querySelector(`[data-index="${selectedRowIdx}"]`)
        ?.scrollIntoView({ block: "nearest" });
    }
  }, [selectedRowIdx]);

  const openSelectedRow = (row: BrowserRowItem): void => {
    setPathInputText(row.kind === "up" ? row.path : `${directory}${row.name}${separator}`);
    setSelectedRowIdx(-1);
    inputDomRef.current?.focus();
  };

  const executeAddAction = (): void => {
    if (!resolvedTarget || isOperationActive) return;

    if (cloneSourceUrl) {
      if (moveSessionId) {
        void ctrl.cloneProject(cloneSourceUrl, resolvedTarget.path, { moveSessionId });
      } else if (repointTargetCwd) {
        void ctrl.cloneProject(cloneSourceUrl, resolvedTarget.path, { repointCwd: repointTargetCwd });
      } else if (targetProjectCwd) {
        void ctrl.cloneProject(cloneSourceUrl, resolvedTarget.path, { attachToCwd: targetProjectCwd });
      } else {
        void ctrl.cloneProject(cloneSourceUrl, resolvedTarget.path);
      }
      return;
    }

    if (moveSessionId) {
      void ctrl.moveSession(moveSessionId, resolvedTarget.path, { create: !resolvedTarget.exists });
      return;
    }

    if (repointTargetCwd) {
      if (!existingProjectMatch) {
        void ctrl.repointProjectFolder(repointTargetCwd, resolvedTarget.path, { create: !resolvedTarget.exists });
      }
      return;
    }

    if (targetProjectCwd) {
      if (!existingProjectMatch) {
        void ctrl.addProjectFolder(targetProjectCwd, resolvedTarget.path, { create: !resolvedTarget.exists });
      }
      return;
    }

    if (existingProjectMatch) {
      ctrl.setAddProjectOpen(false);
      const matchedCwd =
        existingProjectMatch.folders.find((f) => sameFolder(f.cwd, resolvedTarget.path))?.cwd ??
        existingProjectMatch.cwd;
      ctrl.newThread(matchedCwd);
    } else {
      void ctrl.addProject(resolvedTarget.path, { create: !resolvedTarget.exists });
    }
  };

  const handleKeyNavigation = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.nativeEvent.isComposing) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedRowIdx((prev) => Math.min(folderRowItems.length - 1, prev + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedRowIdx((prev) => Math.max(-1, prev - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const currentSelection = selectedRowIdx >= 0 ? folderRowItems[selectedRowIdx] : undefined;
      if (currentSelection && !(e.metaKey || e.ctrlKey)) {
        openSelectedRow(currentSelection);
      } else {
        executeAddAction();
      }
    } else if (e.key === "Tab" && !e.shiftKey) {
      const matchCandidate =
        selectedRowIdx >= 0
          ? folderRowItems[selectedRowIdx]
          : leaf
            ? folderRowItems.find((r) => r.kind === "folder")
            : undefined;

      if (matchCandidate) {
        e.preventDefault();
        openSelectedRow(matchCandidate);
      }
    } else if (e.key === "Backspace" && pathInputText === "" && onNavigateBack) {
      e.preventDefault();
      onNavigateBack();
    }
  };

  const willCreateNew = Boolean(resolvedTarget && !resolvedTarget.exists && !cloneSourceUrl);

  const primaryBtnText = cloneSourceUrl
    ? "Clone"
    : moveSessionId
      ? willCreateNew
        ? "Create & Move"
        : "Move here"
      : repointTargetCwd
        ? existingProjectMatch
          ? "Already added"
          : willCreateNew
            ? "Create & Use"
            : "Use folder"
        : targetProjectCwd
          ? existingProjectMatch
            ? "Already added"
            : willCreateNew
              ? "Create & Add"
              : "Add folder"
          : existingProjectMatch
            ? "Open"
            : willCreateNew
              ? "Create & Add"
              : "Add";

  const isActionDisabled =
    !resolvedTarget ||
    ((targetProjectCwd !== null || repointTargetCwd !== null) && Boolean(existingProjectMatch));

  const hasRowFocus = selectedRowIdx >= 0;

  const revealLabelFormatted = isWin
    ? "Open in File Explorer"
    : currentPlatform === "darwin"
      ? "Open in Finder"
      : "Open in Files";

  let footerStatusFeedback: ReactNode = null;
  if (!isRootValid) {
    footerStatusFeedback = isWin
      ? "Type a full path, like D:\\Projects or ~/code."
      : "Type a full path, like ~/code or /srv/app.";
  } else if (listingResponse.error) {
    footerStatusFeedback = <span className="text-danger-text">{listingResponse.error}</span>;
  } else if (listingResponse.loading) {
    footerStatusFeedback = (
      <span className="flex items-center gap-2">
        <Spinner size={12} /> Loading folders
      </span>
    );
  } else if ((targetProjectCwd || repointTargetCwd) && existingProjectMatch) {
    footerStatusFeedback = `This folder is already part of ${targetProject?.displayName ?? "the project"}.`;
  } else if (activeListing && !activeListing.exists) {
    footerStatusFeedback = cloneSourceUrl
      ? "This folder does not exist yet. Cloning creates it."
      : "This folder does not exist yet. Press Enter to create it.";
  } else if (activeListing && folderRowItems.length === 0) {
    footerStatusFeedback = leaf
      ? cloneSourceUrl
        ? `Cloning creates ${leaf} here.`
        : `No folder starts with “${leaf}”. Press Enter to create it.`
      : "No folders here.";
  }

  const pathPlaceholder = isWin ? "D:\\Projects\\my-app" : "~/code/my-app";

  return (
    <>
      <ContextBanner title={title} />
      <DialogHeader
        onBack={onNavigateBack}
        icon={<FolderPlusIcon size={17} />}
        action={
          <ActionButton
            label={primaryBtnText}
            keys={hasRowFocus ? [MOD, "Enter"] : ["Enter"]}
            busy={isOperationActive}
            disabled={isActionDisabled}
            onClick={executeAddAction}
          />
        }
      >
        <input
          ref={inputDomRef}
          autoFocus
          value={pathInputText}
          spellCheck={false}
          autoComplete="off"
          aria-label={cloneSourceUrl ? "Folder to clone into" : "Folder path"}
          role="combobox"
          aria-expanded
          aria-controls={listboxElemId}
          aria-autocomplete="list"
          aria-activedescendant={hasRowFocus ? `${listboxElemId}-${selectedRowIdx}` : undefined}
          placeholder={pathPlaceholder}
          onChange={(e) => {
            setPathInputText(e.currentTarget.value);
            setSelectedRowIdx(-1);
          }}
          onKeyDown={handleKeyNavigation}
          className={FIELD_INPUT_STYLE}
        />
      </DialogHeader>

      <section className="h-[min(22rem,55vh)] overflow-y-auto p-1.5">
        <p className="px-2.5 pt-1.5 pb-1 text-xs font-medium text-subtle">
          {cloneSourceUrl
            ? "Clone into"
            : moveSessionId
              ? "Choose destination folder"
              : repointTargetCwd
                ? "Choose replacement folder"
                : targetProject
                  ? `Add a folder to ${targetProject.displayName}`
                  : "Folders"}
        </p>

        <GlideList ref={listboxDomRef} id={listboxElemId} role="listbox" aria-label="Folders" className="list-none p-0 m-0">
          {folderRowItems.map((r, i) => (
            <DirectoryBrowserRow
              key={r.kind === "up" ? ".." : r.name}
              id={`${listboxElemId}-${i}`}
              index={i}
              row={r}
              leafPrefix={leaf}
              isHighlighted={i === selectedRowIdx}
              onHighlight={() => setSelectedRowIdx(i)}
              onSelect={() => openSelectedRow(r)}
            />
          ))}
        </GlideList>

        {footerStatusFeedback && (
          <p className="px-2.5 py-3 text-sm text-muted">{footerStatusFeedback}</p>
        )}
      </section>

      <DialogFooter
        hints={[
          { label: "Navigate", keys: ["↑", "↓"] },
          { label: hasRowFocus ? "Open folder" : primaryBtnText, keys: ["Enter"] },
          ...(onNavigateBack ? [{ label: "Back", keys: ["Backspace"] }] : []),
          { label: "Close", keys: ["Esc"] },
        ]}
        right={
          activeListing?.exists && (
            <button
              type="button"
              onClick={() => {
                const selectedRow = selectedRowIdx >= 0 ? folderRowItems[selectedRowIdx] : undefined;
                const targetToReveal =
                  selectedRow?.kind === "folder"
                    ? `${withTrailingSeparator(activeListing.directory, activeListing.separator)}${selectedRow.name}`
                    : resolvedTarget?.exists
                      ? resolvedTarget.path
                      : activeListing.directory;
                void ctrl.revealPath(targetToReveal);
              }}
              className="shrink-0 rounded-md px-1.5 py-0.5 text-xs text-muted transition-colors hover:bg-hover hover:text-fg"
            >
              {revealLabelFormatted}
            </button>
          )
        }
      />
    </>
  );
}

interface DialogHeaderProps {
  onBack?: () => void;
  icon?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}

function DialogHeader({ onBack, icon, action, children }: DialogHeaderProps): JSX.Element {
  return (
    <header className="flex h-14 min-w-0 items-center gap-2 groove-b pr-2.5 pl-2 @min-[480px]:pr-3">
      {onBack ? (
        <button
          onClick={onBack}
          aria-label="Back"
          type="button"
          className="flex size-9 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <ArrowLeftIcon size={17} aria-hidden="true" />
        </button>
      ) : icon ? (
        <span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center text-subtle">
          {icon}
        </span>
      ) : (
        <span className="w-2" />
      )}
      {children}
      {action}
    </header>
  );
}

interface ActionButtonProps {
  label: string;
  keys: string[];
  onClick: () => void;
  disabled?: boolean;
  busy?: boolean;
}

function ActionButton({
  label,
  keys,
  onClick,
  disabled,
  busy,
}: ActionButtonProps): JSX.Element {
  return (
    <button
      onClick={onClick}
      disabled={disabled || busy}
      type="button"
      className="flex h-8 shrink-0 items-stretch overflow-hidden rounded-lg text-xs font-medium shadow-btn transition-opacity disabled:opacity-50"
    >
      <span className="flex items-center gap-1.5 bg-raised px-2.5 text-fg">
        {busy && <Spinner size={11} />}
        <span>{label}</span>
      </span>
      <span className="flex items-center border-l border-line bg-sunken px-2 text-muted">
        {keys.join(" ")}
      </span>
    </button>
  );
}

interface DialogFooterProps {
  hints: { keys: string[]; label: string }[];
  right?: ReactNode;
}

function DialogFooter({ hints, right }: DialogFooterProps): JSX.Element {
  return (
    <footer className="flex min-h-11 flex-wrap items-center gap-x-4 gap-y-1 groove-t bg-sunken px-3 py-2 text-xs text-muted @min-[480px]:px-4">
      {hints.map((hint) => (
        <span key={hint.label} className="inline-flex items-center gap-1.5">
          <span className="flex gap-0.5">
            {hint.keys.map((k) => (
              <Kbd key={k}>{k}</Kbd>
            ))}
          </span>
          <span>{hint.label}</span>
        </span>
      ))}
      <span className="flex-1" />
      {right}
    </footer>
  );
}
