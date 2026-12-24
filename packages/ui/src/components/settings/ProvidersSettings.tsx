import { useEffect, useId, useState } from "react";
import { useApp, useController } from "../../app/context.js";
import type {
  CompanionFleetSnapshot,
  DiscoveredFleetMachine,
  LocalProviderDiscoveryResult,
  LocalRuntimeStatusView,
  LocalRuntimeUpdateCheckView,
} from "../../client.js";
import { classifyEndpointLocality, modelReadinessPills, providerBadgeName } from "../../model/models.js";
import { projectForCwd } from "../../model/status.js";
import type { AccountView, ApiProviderKind, ProviderAccountView, ProviderAuthStatus, ProviderId, ProviderView } from "../../types.js";
import { ArrowSquareOutIcon, ArrowsClockwiseIcon, CheckCircleIcon, PencilSimpleIcon, PlusIcon, SignInIcon, TrashIcon, WarningIcon } from "../ui/icons.js";
import { CopyButton } from "../ui/Markdown.js";
import { Modal } from "../ui/overlays.js";
import { Button, Spinner, cn } from "../ui/primitives.js";
import { Pick, Row, Section } from "./layout.js";

const INPUT_CLASS =
  "h-9 w-full rounded-lg border border-line bg-sunken px-3 text-sm text-fg outline-none focus-visible:ring-2 focus-visible:ring-focus shadow-well";

export const API_PRESETS: readonly {
  id: string;
  label: string;
  apiKind: ApiProviderKind;
  baseUrl: string;
  defaultModelId: string;
  customModels: string;
  needsKey: boolean;
}[] = [
  {
    id: "openrouter",
    label: "OpenRouter",
    apiKind: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModelId: "anthropic/claude-sonnet-4.6",
    customModels: "openai/gpt-5.4, google/gemini-2.5-pro, deepseek/deepseek-r1",
    needsKey: true,
  },
  {
    id: "venice",
    label: "Venice",
    apiKind: "openai",
    baseUrl: "https://api.venice.ai/api/v1",
    defaultModelId: "llama-3.3-70b",
    customModels: "qwen-2.5-coder-32b, deepseek-r1-671b",
    needsKey: true,
  },
  {
    id: "openai",
    label: "OpenAI API",
    apiKind: "openai",
    baseUrl: "https://api.openai.com/v1",
    defaultModelId: "gpt-5.4",
    customModels: "gpt-5.3-codex, gpt-5-mini, o3",
    needsKey: true,
  },
  {
    id: "anthropic",
    label: "Anthropic API",
    apiKind: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    defaultModelId: "claude-sonnet-4-6",
    customModels: "claude-opus-4-6, claude-haiku-4-5",
    needsKey: true,
  },
  {
    id: "google",
    label: "Google Gemini API",
    apiKind: "google",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModelId: "gemini-2.5-pro",
    customModels: "gemini-2.5-flash",
    needsKey: true,
  },
  {
    id: "unsloth",
    label: "Unsloth Studio (local)",
    apiKind: "openai",
    baseUrl: "http://127.0.0.1:8888/v1",
    defaultModelId: "qwen4",
    customModels: "qwen4-long, cellgemma",
    needsKey: true,
  },
  {
    id: "ollama",
    label: "Ollama (local)",
    apiKind: "openai",
    baseUrl: "http://127.0.0.1:11434/v1",
    defaultModelId: "qwen3:8b",
    customModels: "",
    needsKey: false,
  },
  {
    id: "lmstudio",
    label: "LM Studio (local)",
    apiKind: "openai",
    baseUrl: "http://127.0.0.1:1234/v1",
    defaultModelId: "local-model",
    customModels: "",
    needsKey: false,
  },
  {
    id: "vllm",
    label: "vLLM / llama.cpp",
    apiKind: "openai",
    baseUrl: "http://127.0.0.1:8000/v1",
    defaultModelId: "local-model",
    customModels: "",
    needsKey: false,
  },
];

function StatusPill(props: { tone: "ok" | "warn" | "neutral"; pulsing?: boolean; children: string }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs font-medium shadow-[var(--rim-top)] tabular-nums",
        props.tone === "ok"
          ? "bg-ok-soft text-ok-text"
          : props.tone === "warn"
            ? "bg-warn-soft text-warn-text"
            : "bg-active text-muted",
      )}
    >
      {props.pulsing ? <span aria-hidden="true" className="attention-pulse size-1.5 shrink-0 rounded-full bg-warn" /> : null}
      {props.children}
    </span>
  );
}

function isProviderAccount(a: ProviderAccountView | AccountView): a is ProviderAccountView {
  return "providerId" in a;
}

function authBadge(
  auth: ProviderAuthStatus | null | undefined,
  binaryAvailable: boolean,
  autoProvision = false,
): { tone: "ok" | "warn" | "neutral"; label: string } {
  if (!binaryAvailable) {
    return autoProvision
      ? { tone: "neutral", label: "Ready to connect" }
      : { tone: "neutral", label: "Not installed" };
  }
  if (!auth) {
    return { tone: "neutral", label: "Ready to connect" };
  }
  switch (auth.state) {
    case "authenticated":
      return { tone: "ok", label: auth.planTier ? `Signed in (${auth.planTier})` : "Signed in" };
    case "ready":
      return { tone: "ok", label: "Ready" };
    case "unauthenticated":
    case "missing-key":
      return { tone: "warn", label: "Sign in required" };
    default:
      return { tone: "neutral", label: "Ready to connect" };
  }
}

function AddCliProfileModal(props: {
  provider: ProviderView | null;
  onOpenChange: (open: boolean) => void;
}) {
  const controller = useController();
  const [name, setName] = useState("");
  const [allowAmbientKeys, setAllowAmbientKeys] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (props.provider) {
      setName("");
      setAllowAmbientKeys(false);
    }
  }, [props.provider]);

  const provider = props.provider;
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24);
  const profileId = provider && slug ? `${provider.id}-${slug}` : "";

  async function submit() {
    if (!provider || !name.trim() || !profileId || saving) {
      return;
    }
    setSaving(true);
    const created = await controller.saveProviderAccount(null, {
      id: profileId,
      providerId: provider.id,
      name: name.trim(),
      stripAmbientKeys: !allowAmbientKeys,
    });
    setSaving(false);
    if (created) {
      props.onOpenChange(false);
      if (!allowAmbientKeys) {
        void controller.beginProviderLogin(provider.id, created.id);
      }
    }
  }

  return (
    <Modal
      open={provider !== null}
      onOpenChange={(open) => {
        if (!saving) {
          props.onOpenChange(open);
        }
      }}
      title={provider ? `Add ${provider.displayName} profile` : "Add profile"}
      description="Each profile gets its own isolated CLI configuration directory so work and personal subscriptions stay separate."
    >
      <div className="mt-4 flex flex-col gap-3">
        <div className="flex flex-col gap-1.5">
          <label className="text-xs font-medium text-muted" htmlFor="cli-profile-name">
            Profile label
          </label>
          <input
            id="cli-profile-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Work, Personal, or API Key"
            className={INPUT_CLASS}
          />
        </div>
        <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-line bg-sunken/50 p-2.5 text-xs text-muted shadow-well">
          <input
            type="checkbox"
            checked={allowAmbientKeys}
            onChange={(e) => setAllowAmbientKeys(e.target.checked)}
            className="mt-0.5 accent-[var(--accent)]"
          />
          <span>
            Allow ambient API key environment variables (such as <code className="font-mono">OPENAI_API_KEY</code>,{" "}
            <code className="font-mono">ANTHROPIC_API_KEY</code>, or <code className="font-mono">GEMINI_API_KEY</code>) for this profile.
          </span>
        </label>
        {profileId ? <p className="font-mono text-xs text-subtle">Profile id: {profileId}</p> : null}
      </div>
      <div className="mt-6 flex justify-end gap-2">
        <Button variant="ghost" disabled={saving} onClick={() => props.onOpenChange(false)}>
          Cancel
        </Button>
        <Button variant="primary" disabled={!name.trim() || !profileId || saving} loading={saving} onClick={() => void submit()}>
          {allowAmbientKeys ? "Create profile" : "Create & sign in"}
        </Button>
      </div>
    </Modal>
  );
}

export function endpointKeyGuidance(
  baseUrl: string,
  presetNeedsKey: boolean,
  hasSavedKey = false,
): { labelHint: string; isUnsloth: boolean; requiresKey: boolean } {
  const isUnsloth = /^https?:\/\/(?:127\.0\.0\.1|localhost):8888(?:\/|$)/i.test(baseUrl.trim());
  const requiresKey = presetNeedsKey || isUnsloth;
  const labelHint = hasSavedKey
    ? "(leave blank to keep saved key)"
    : isUnsloth
      ? "(required for Unsloth Studio)"
      : requiresKey
        ? "(required)"
        : "(optional for local servers)";
  return { labelHint, isUnsloth, requiresKey };
}

export function ApiEndpointModal(props: {
  open: boolean;
  editing: ProviderAccountView | null;
  onOpenChange: (open: boolean) => void;
}) {
  const controller = useController();
  const activeProject = useApp((s) => projectForCwd(s.projects, s.prefs.lastProject) ?? s.projects[0] ?? null);
  const [name, setName] = useState("");
  const [apiKind, setApiKind] = useState<ApiProviderKind>("openai");
  const [baseUrl, setBaseUrl] = useState("https://openrouter.ai/api/v1");
  const [apiKey, setApiKey] = useState("");
  const [defaultModelId, setDefaultModelId] = useState("");
  const [customModels, setCustomModels] = useState("");
  const [selectedPresetNeedsKey, setSelectedPresetNeedsKey] = useState<boolean>(API_PRESETS[0]!.needsKey);
  const [useForProject, setUseForProject] = useState(false);
  const [saving, setSaving] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [discovery, setDiscovery] = useState<LocalProviderDiscoveryResult | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);

  useEffect(() => {
    if (!props.open) {
      return;
    }
    setDiscovery(null);
    setScanError(null);
    if (props.editing) {
      setName(props.editing.name);
      setApiKind(props.editing.apiKind ?? "openai");
      setBaseUrl(props.editing.apiBaseUrl ?? "");
      setApiKey("");
      setDefaultModelId(props.editing.defaultModelId ?? "");
      setCustomModels((props.editing.customModels ?? []).join(", "));
      setSelectedPresetNeedsKey(false);
      setUseForProject(false);
    } else {
      const preset = API_PRESETS[0]!;
      setName(preset.label);
      setApiKind(preset.apiKind);
      setBaseUrl(preset.baseUrl);
      setApiKey("");
      setDefaultModelId(preset.defaultModelId);
      setCustomModels(preset.customModels);
      setSelectedPresetNeedsKey(preset.needsKey);
      setUseForProject(false);
    }
  }, [props.open, props.editing]);

  const applyPreset = (preset: (typeof API_PRESETS)[number]) => {
    setName(preset.label);
    setApiKind(preset.apiKind);
    setBaseUrl(preset.baseUrl);
    setDefaultModelId(preset.defaultModelId);
    setCustomModels(preset.customModels);
    setSelectedPresetNeedsKey(preset.needsKey);
  };

  async function scanServers() {
    if (!controller.client?.discoverLocalProviders || scanning) {
      return;
    }
    setScanning(true);
    setScanError(null);
    try {
      const result = await controller.client.discoverLocalProviders();
      setDiscovery(result);
    } catch (err) {
      setScanError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  }

  function applyDiscoveredServer(label: string, baseUrlValue: string, models: string[], activeModel?: string) {
    const primary = activeModel ?? models[0] ?? "qwen4";
    const others = models.filter((m) => m !== primary);
    setName(label);
    setApiKind("openai");
    setBaseUrl(baseUrlValue);
    setDefaultModelId(primary);
    setCustomModels(others.join(", "));
    setSelectedPresetNeedsKey(/:8888(?:\/|$)/.test(baseUrlValue));
  }

  const { labelHint, isUnsloth: isUnslothUrl } = endpointKeyGuidance(
    baseUrl,
    selectedPresetNeedsKey,
    Boolean(props.editing?.hasApiKey),
  );

  async function submit() {
    if (!name.trim() || !baseUrl.trim() || saving) {
      return;
    }
    const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "endpoint";
    const id = props.editing?.id ?? `api-${slug}-${Date.now().toString(36).slice(-4)}`;
    const models = customModels
      .split(/[,\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    setSaving(true);
    const saved = await controller.saveProviderAccount(props.editing?.id ?? null, {
      ...(props.editing ? {} : { id, providerId: "api" }),
      name: name.trim(),
      apiKind,
      apiBaseUrl: baseUrl.trim(),
      defaultModelId: defaultModelId.trim() || null,
      customModels: models,
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    });
    setSaving(false);
    if (saved) {
      if (useForProject && activeProject) {
        void controller.setProjectDefaultAccount(activeProject.cwd, saved.id, "api");
      }
      props.onOpenChange(false);
    }
  }

  return (
    <Modal
      open={props.open}
      onOpenChange={(open) => {
        if (!saving) {
          props.onOpenChange(open);
        }
      }}
      title={props.editing ? `Edit ${props.editing.name}` : "Add API or local model endpoint"}
      description="Connect OpenRouter, Venice, OpenAI/Anthropic/Google API keys, or local servers (Ollama, LM Studio, llama.cpp, vLLM). Keys are saved in a 0600 local file and never sent back to the browser."
      className="top-[5vh] max-h-[90dvh] w-[min(580px,calc(100%-32px))] overflow-y-auto"
    >
      <div className="mt-4 flex flex-col gap-3">
        {!props.editing ? (
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted">Presets</span>
              {controller.client?.discoverLocalProviders ? (
                <Button size="sm" variant="ghost" loading={scanning} onClick={() => void scanServers()}>
                  <ArrowsClockwiseIcon size={12} /> Scan local & tailnet servers
                </Button>
              ) : null}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {API_PRESETS.map((preset) => (
                <Button key={preset.id} size="sm" variant="secondary" onClick={() => applyPreset(preset)}>
                  {preset.label}
                </Button>
              ))}
            </div>
            {scanError ? <p className="text-xs text-danger-text">{scanError}</p> : null}
            {discovery ? (
              <div className="space-y-1.5 rounded-lg border border-line bg-sunken/50 p-2.5 text-xs shadow-well">
                {discovery.hardware.gpus.length > 0 ? (
                  <p className="font-mono text-2xs text-muted">
                    Hardware: {discovery.hardware.gpus.map((g) => `${g.name} (${Math.round(g.memoryTotalMiB / 1024)} GiB)`).join(" + ")}
                  </p>
                ) : null}
                <div className="flex flex-wrap gap-1.5">
                  {discovery.localServers.map((srv) => (
                    <Button
                      key={srv.id}
                      size="sm"
                      variant="secondary"
                      onClick={() => applyDiscoveredServer(srv.label, srv.baseUrl, srv.models, srv.activeModel)}
                    >
                      {srv.label}
                      {srv.models.length > 0 ? ` (${srv.models.length})` : ""}
                    </Button>
                  ))}
                  {discovery.tailnetMachines.flatMap((machine) =>
                    machine.modelServers.map((srv) => (
                      <Button
                        key={`${machine.id}-${srv.id}`}
                        size="sm"
                        variant="secondary"
                        onClick={() =>
                          applyDiscoveredServer(
                            `${machine.hostname} · ${srv.label}`,
                            srv.baseUrl,
                            srv.models,
                            srv.activeModel,
                          )
                        }
                      >
                        {machine.hostname} · {srv.kind}
                      </Button>
                    )),
                  )}
                  {discovery.localServers.length === 0 && discovery.tailnetMachines.length === 0 ? (
                    <span className="text-muted">No running local or tailnet model servers detected.</span>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
        <div className="flex flex-col gap-1.5">
          <label className="text-xs font-medium text-muted" htmlFor="api-endpoint-name">
            Label
          </label>
          <input
            id="api-endpoint-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="OpenRouter, Venice, Local Ollama…"
            className={INPUT_CLASS}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-muted">Wire protocol</span>
          <Pick<ApiProviderKind>
            value={apiKind}
            options={[
              { value: "openai", label: "OpenAI-compatible" },
              { value: "anthropic", label: "Anthropic Messages" },
              { value: "google", label: "Google Gemini" },
            ]}
            onChange={setApiKind}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <label className="text-xs font-medium text-muted" htmlFor="api-endpoint-url">
            Base URL
          </label>
          <input
            id="api-endpoint-url"
            type="text"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://openrouter.ai/api/v1"
            className={`${INPUT_CLASS} font-mono text-xs`}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <label className="text-xs font-medium text-muted" htmlFor="api-endpoint-key">
            API key {labelHint}
          </label>
          <input
            id="api-endpoint-key"
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={props.editing?.hasApiKey ? "Saved locally" : "sk-…"}
            className={`${INPUT_CLASS} font-mono text-xs`}
          />
          {isUnslothUrl ? (
            <p className="text-2xs leading-4 text-muted">
              Unsloth Studio (:8888/v1) requires a Bearer API key. For zero-config local routing with no manual key, use{" "}
              <span className="font-medium text-fg">Scan local &amp; tailnet servers</span> or Ancilla&apos;s built-in mesh at{" "}
              <code className="rounded bg-sunken px-1 py-0.5 font-mono shadow-tag">http://127.0.0.1:8787/api/mesh/v1</code> (<code className="font-mono">api-mesh-local</code>).
            </p>
          ) : null}
        </div>
        <div className="flex flex-col gap-1.5">
          <label className="text-xs font-medium text-muted" htmlFor="api-endpoint-model">
            Default model id
          </label>
          <input
            id="api-endpoint-model"
            type="text"
            value={defaultModelId}
            onChange={(e) => setDefaultModelId(e.target.value)}
            placeholder="anthropic/claude-sonnet-4.6"
            className={`${INPUT_CLASS} font-mono text-xs`}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <label className="text-xs font-medium text-muted" htmlFor="api-endpoint-models">
            Additional model ids (comma-separated)
          </label>
          <input
            id="api-endpoint-models"
            type="text"
            value={customModels}
            onChange={(e) => setCustomModels(e.target.value)}
            placeholder="openai/gpt-5.4, google/gemini-2.5-pro"
            className={`${INPUT_CLASS} font-mono text-xs`}
          />
        </div>
        {activeProject ? (
          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-line bg-sunken/50 p-2.5 text-xs text-muted shadow-well">
            <input
              type="checkbox"
              checked={useForProject}
              onChange={(e) => setUseForProject(e.target.checked)}
              className="accent-[var(--accent)]"
            />
            <span>Use this endpoint for {activeProject.displayName}</span>
          </label>
        ) : null}
      </div>
      <div className="mt-6 flex justify-end gap-2">
        <Button variant="ghost" disabled={saving} onClick={() => props.onOpenChange(false)}>
          Cancel
        </Button>
        <Button variant="primary" disabled={!name.trim() || !baseUrl.trim() || saving} loading={saving} onClick={() => void submit()}>
          {props.editing ? "Save changes" : "Add endpoint"}
        </Button>
      </div>
    </Modal>
  );
}

function CustomAcpModal(props: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const controller = useController();
  const [name, setName] = useState("");
  const [binaryPath, setBinaryPath] = useState("");
  const [argsText, setArgsText] = useState("--acp");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (props.open) {
      setName("");
      setBinaryPath("");
      setArgsText("--acp");
    }
  }, [props.open]);

  async function submit() {
    if (!name.trim() || !binaryPath.trim() || saving) {
      return;
    }
    const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "custom";
    const providerId: ProviderId = `acp:${slug}`;
    const customArgs = argsText
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    setSaving(true);
    const saved = await controller.saveProviderAccount(null, {
      id: `acp-${slug}`,
      providerId,
      name: name.trim(),
      binaryPath: binaryPath.trim(),
      customArgs,
    });
    setSaving(false);
    if (saved) {
      props.onOpenChange(false);
    }
  }

  return (
    <Modal
      open={props.open}
      onOpenChange={(open) => {
        if (!saving) {
          props.onOpenChange(open);
        }
      }}
      title="Add custom ACP agent"
      description="Register any CLI that speaks the open Agent Client Protocol (JSON-RPC 2.0 over stdio)."
    >
      <div className="mt-4 flex flex-col gap-3">
        <div className="flex flex-col gap-1.5">
          <label className="text-xs font-medium text-muted" htmlFor="acp-agent-name">
            Agent name
          </label>
          <input
            id="acp-agent-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Goose, Cline ACP, Custom Agent…"
            className={INPUT_CLASS}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <label className="text-xs font-medium text-muted" htmlFor="acp-agent-bin">
            Executable name or path
          </label>
          <input
            id="acp-agent-bin"
            type="text"
            value={binaryPath}
            onChange={(e) => setBinaryPath(e.target.value)}
            placeholder="goose"
            className={`${INPUT_CLASS} font-mono text-xs`}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <label className="text-xs font-medium text-muted" htmlFor="acp-agent-args">
            Arguments (space-separated)
          </label>
          <input
            id="acp-agent-args"
            type="text"
            value={argsText}
            onChange={(e) => setArgsText(e.target.value)}
            placeholder="acp"
            className={`${INPUT_CLASS} font-mono text-xs`}
          />
        </div>
      </div>
      <div className="mt-6 flex justify-end gap-2">
        <Button variant="ghost" disabled={saving} onClick={() => props.onOpenChange(false)}>
          Cancel
        </Button>
        <Button variant="primary" disabled={!name.trim() || !binaryPath.trim() || saving} loading={saving} onClick={() => void submit()}>
          Add ACP agent
        </Button>
      </div>
    </Modal>
  );
}

export function ProviderLoginBody() {
  const controller = useController();
  const login = useApp((s) => s.providerLogin);
  const providers = useApp((s) => s.providers);
  const [authCode, setAuthCode] = useState("");
  const codeInputId = useId();
  const provider = providers?.find((p) => p.id === login?.providerId);
  const providerName = provider?.displayName ?? (login ? providerBadgeName(login.providerId) : "Provider");

  useEffect(() => {
    setAuthCode("");
  }, [login?.loginId, login?.providerId, login?.accountId, login?.url]);

  if (!login) {
    return null;
  }

  const trimmedCode = authCode.trim();
  const submitCode = () => {
    if (!trimmedCode || login.submittingCode || typeof controller.submitProviderLoginCode !== "function") {
      return;
    }
    void controller.submitProviderLoginCode(trimmedCode);
  };

  return (
    <div className="mt-4 flex flex-col gap-4">
      {login.status === "done" ? (
        <>
          <p role="status" className="flex items-start gap-2 text-sm text-fg">
            <CheckCircleIcon size={18} className="mt-0.5 shrink-0 text-ok-text" />
            <span>{providerName} confirmed your subscription login.</span>
          </p>
          <p className="text-xs leading-relaxed text-muted">
            Select {providerName} from the Provider &amp; Account menu beside the model picker when starting a new thread.
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            {typeof controller.setThreadProvider === "function" ? (
              <Button
                variant="secondary"
                onClick={() => {
                  void controller.setThreadProvider(login.providerId, login.accountId);
                  controller.cancelProviderLogin();
                }}
              >
                Use for new threads
              </Button>
            ) : null}
            <Button variant="primary" onClick={() => controller.cancelProviderLogin()}>
              Continue
            </Button>
          </div>
        </>
      ) : login.status === "starting" || login.status === "preparing" ? (
        <>
          <p role="status" className="flex items-center gap-2 text-sm text-fg">
            <Spinner size={14} />{" "}
            {login.status === "preparing"
              ? (login.message ?? `Setting up ${providerName} automatically…`)
              : `Starting ${providerName} sign-in…`}
          </p>
          {login.status === "preparing" ? (
            <p className="text-xs leading-relaxed text-muted">
              Ancilla sets up {provider?.vendorName ?? providerName}&apos;s official runtime automatically in the background. You&apos;ll only be asked to sign in.
            </p>
          ) : null}
          <div className="flex justify-end">
            <Button variant="ghost" onClick={() => controller.cancelProviderLogin()}>
              Cancel
            </Button>
          </div>
        </>
      ) : (
        <>
          {login.message ? (
            <p
              role={login.status === "error" || /invalid|error|failed|expired|denied/i.test(login.message) ? "alert" : undefined}
              className={cn(
                "text-sm leading-relaxed",
                login.status === "error" || /invalid|error|failed|expired|denied/i.test(login.message) ? "text-warn-text" : "text-muted",
              )}
            >
              {login.message}
            </p>
          ) : null}
          {login.code ? (
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted">Verification code</span>
              <div className="flex w-fit max-w-full items-center gap-3 rounded-lg border border-line bg-sunken py-2 pr-2 pl-3 shadow-well">
                <code className="break-all font-mono text-lg tracking-wide text-fg">{login.code}</code>
                <CopyButton text={login.code} label="Copy sign-in code" />
              </div>
            </div>
          ) : null}
          {login.url ? (
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted">Browser sign-in link</span>
              <div className="flex items-center gap-2 rounded-lg border border-line bg-sunken py-1.5 pr-1.5 pl-3 font-mono text-xs text-muted shadow-well">
                <span className="min-w-0 flex-1 truncate">{login.url}</span>
                <CopyButton text={login.url} label="Copy sign-in link" />
              </div>
            </div>
          ) : null}
          {login.needsCodeInput && login.status === "waiting" ? (
            <form
              className="flex flex-col gap-2 rounded-lg border border-line bg-sunken/50 p-3 shadow-well"
              onSubmit={(event) => {
                event.preventDefault();
                submitCode();
              }}
            >
              <label htmlFor={codeInputId} className="text-xs font-medium text-fg">
                Authorization code from browser
              </label>
              <p className="text-xs leading-relaxed text-muted">
                Open the sign-in page, approve access in your browser, then paste the authorization code or callback URL shown there:
              </p>
              <div className="flex items-center gap-2">
                <input
                  id={codeInputId}
                  type="text"
                  value={authCode}
                  onChange={(event) => setAuthCode(event.currentTarget.value)}
                  placeholder="Paste authorization code or callback URL…"
                  spellCheck={false}
                  autoComplete="off"
                  disabled={login.submittingCode}
                  className="h-8 min-w-0 flex-1 rounded-lg border border-line bg-raised px-3 font-mono text-xs text-fg outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-focus"
                />
                <Button
                  size="sm"
                  variant="primary"
                  type="submit"
                  disabled={!trimmedCode || Boolean(login.submittingCode)}
                  loading={Boolean(login.submittingCode)}
                >
                  Complete sign-in
                </Button>
              </div>
            </form>
          ) : null}
          {login.terminalCommand && login.status === "interactive" ? (
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted">Terminal sign-in command</span>
              <div className="flex items-center gap-2 rounded-lg border border-line bg-sunken py-1.5 pr-1.5 pl-3 font-mono text-xs text-fg shadow-well">
                <span className="min-w-0 flex-1 break-all">{login.terminalCommand}</span>
                <CopyButton text={login.terminalCommand} label="Copy command" />
              </div>
            </div>
          ) : null}
          {login.status === "waiting" ? (
            <p role="status" className="flex items-center gap-2 text-xs text-subtle">
              <Spinner size={12} /> Waiting for {providerName} browser sign-in to complete…
            </p>
          ) : null}
          <p className="text-xs leading-relaxed text-subtle">
            {providerName} manages its own credentials locally. Ancilla never reads or copies your OAuth tokens.
          </p>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button variant="ghost" onClick={() => controller.cancelProviderLogin()}>
              Close
            </Button>
            {login.status === "error" ? (
              <Button
                variant="primary"
                onClick={() => void controller.beginProviderLogin(login.providerId, login.accountId)}
              >
                <ArrowsClockwiseIcon size={14} /> Try again
              </Button>
            ) : (
              <>
                {login.canSwitchToCodeFlow && !login.url ? (
                  <Button
                    variant="secondary"
                    onClick={() => void controller.beginProviderLogin(login.providerId, login.accountId, { codeFlow: true })}
                  >
                    Use link &amp; code instead
                  </Button>
                ) : null}
                <Button variant="secondary" onClick={() => void controller.checkProviderLogin()}>
                  <ArrowsClockwiseIcon size={14} /> Check sign-in
                </Button>
                {login.url ? (
                  <a
                    href={login.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex h-8 items-center justify-center gap-2 rounded-lg bg-inverse px-3 text-sm font-medium text-inverse-fg outline-offset-4 hover:opacity-90"
                  >
                    <ArrowSquareOutIcon size={14} /> Open sign-in page
                  </a>
                ) : null}
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/** Mounted globally in AncillaApp so CLI provider sign-in works from any screen. */
export function ProviderLoginModal() {
  const controller = useController();
  const login = useApp((s) => s.providerLogin);
  const providers = useApp((s) => s.providers);
  const provider = providers?.find((p) => p.id === login?.providerId);
  const providerName = provider?.displayName ?? (login ? providerBadgeName(login.providerId) : "Provider");
  const accountLabel = login?.accountId
    ? (provider?.accounts.find((a) => a.id === login.accountId)?.name ?? login.accountId)
    : "Default account";

  return (
    <Modal
      open={login !== null}
      onOpenChange={(open) => {
        if (!open) {
          controller.cancelProviderLogin();
        }
      }}
      title={login?.status === "done" ? `${providerName} sign-in confirmed` : `Connect ${providerName}`}
      description={`Profile: ${accountLabel}`}
      className="top-[6vh] max-h-[88dvh] w-[min(560px,calc(100%-32px))] overflow-y-auto"
    >
      <ProviderLoginBody />
    </Modal>
  );
}

export interface LocalRuntimeSectionProps {
  localRt: LocalRuntimeStatusView;
  busy: string | null;
  note: string | null;
  updateInfo: LocalRuntimeUpdateCheckView | null;
  gpuPickByModel: Record<string, string>;
  customBinDraft: string;
  onGpuPickChange: (modelId: string, value: string) => void;
  onCustomBinDraftChange: (value: string) => void;
  onScan: () => void;
  onCheckUpdates: () => void;
  onInstallUpdate: () => void;
  onLoadModel: (modelId: string) => void;
  onUnloadModel: (modelId: string | null) => void;
  onCohostPolicyChange: (policy: "auto" | "prefer-speed" | "always-evict") => void;
  onChannelChange: (channel: "stable" | "latest" | "custom") => void;
  onSaveCustomBinary: () => void;
  onClearCustomBinary: () => void;
}

export function LocalRuntimeSection({
  localRt,
  busy,
  note,
  updateInfo,
  gpuPickByModel,
  customBinDraft,
  onGpuPickChange,
  onCustomBinDraftChange,
  onScan,
  onCheckUpdates,
  onInstallUpdate,
  onLoadModel,
  onUnloadModel,
  onCohostPolicyChange,
  onChannelChange,
  onSaveCustomBinary,
  onClearCustomBinary,
}: LocalRuntimeSectionProps) {
  const visibleModels = localRt.models.filter(
    (m) => Boolean(m.aliasFor) || !localRt.models.some((other) => other.aliasFor && other.canonicalId === m.canonicalId),
  );
  return (
    <Section title="Local inference runtime (built-in)">
      <Row
        label={
          <span className="inline-flex flex-wrap items-center gap-2">
            <span>Native llama.cpp &amp; Transformers manager</span>
            <StatusPill tone={localRt.llamaBinary.available ? "ok" : "warn"}>
              {localRt.llamaBinary.available
                ? `${localRt.llamaBinary.accelerator.toUpperCase()}${localRt.llamaBinary.buildNumber ? ` · b${localRt.llamaBinary.buildNumber}` : ""}`
                : "llama-server not found"}
            </StatusPill>
            {localRt.pythonRuntime.available ? (
              <StatusPill tone="ok">
                {`Transformers ${localRt.pythonRuntime.transformersVersion ?? ""}`.trim()}
              </StatusPill>
            ) : null}
          </span>
        }
        description={[
          `Shared HuggingFace cache: ${localRt.hfCacheDir}`,
          localRt.hardware.gpus.length > 0
            ? localRt.hardware.gpus
                .map(
                  (g) =>
                    `GPU ${g.index}: ${g.name.replace(/^NVIDIA GeForce /i, "")} (${(g.memoryUsedMiB / 1024).toFixed(1)}/${(g.memoryTotalMiB / 1024).toFixed(0)} GiB)`,
                )
                .join(" · ")
            : "CPU / Unified memory",
          "Direct 1-hop streaming with native logprobs, n>1, /slots KV persistence, and multi-GPU co-hosting.",
        ].join(" · ")}
      >
        <div className="flex flex-wrap items-center gap-2">
          {(localRt.queueDepth ?? 0) > 0 ? (
            <StatusPill tone="warn">{`${localRt.queueDepth} queued`}</StatusPill>
          ) : null}
          <Button size="sm" variant="secondary" loading={busy === "scan"} disabled={Boolean(busy)} onClick={onScan}>
            <ArrowsClockwiseIcon size={13} /> Rescan cache
          </Button>
          <Button size="sm" variant="ghost" loading={busy === "update"} disabled={Boolean(busy)} onClick={onCheckUpdates}>
            Check updates
          </Button>
          {localRt.instances.length > 0 ? (
            <Button size="sm" variant="ghost" loading={busy === "unload:all"} disabled={Boolean(busy)} onClick={() => onUnloadModel(null)}>
              Unload all
            </Button>
          ) : null}
        </div>
      </Row>
      <Row
        label="Multi-GPU placement policy"
        description="Auto co-hosts compatible models across free GPUs without wiping KV caches; prefer-speed spans all GPUs when idle."
      >
        <Pick
          value={localRt.config.cohostPolicy}
          disabled={Boolean(busy)}
          onChange={(val) => onCohostPolicyChange(val as "auto" | "prefer-speed" | "always-evict")}
          options={[
            { value: "auto", label: "Auto co-host (preserve KV)" },
            { value: "prefer-speed", label: "Prefer multi-GPU speed" },
            { value: "always-evict", label: "Single resident slot" },
          ]}
        />
      </Row>
      <Row
        label="Runtime channel &amp; binary"
        description={
          localRt.llamaBinary.path
            ? `Active llama-server (${localRt.llamaBinary.source}): ${localRt.llamaBinary.path}`
            : localRt.llamaBinary.error ?? "Install a managed llama.cpp channel or point to a custom llama-server binary."
        }
      >
        <Pick
          value={localRt.config.channel}
          disabled={Boolean(busy)}
          onChange={(val) => onChannelChange(val as "stable" | "latest" | "custom")}
          options={[
            { value: "stable", label: "Stable (pinned)" },
            { value: "latest", label: "Latest release" },
            { value: "custom", label: "Custom binary" },
          ]}
        />
      </Row>
      {localRt.config.channel === "custom" || Boolean(localRt.config.llamaServerPath) ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-line bg-sunken/30 px-5 py-2.5">
          <input
            type="text"
            aria-label="Custom llama-server binary path"
            value={customBinDraft}
            onChange={(e) => onCustomBinDraftChange(e.target.value)}
            placeholder="/path/to/llama-server"
            className={cn(INPUT_CLASS, "h-8 min-w-[180px] flex-1 text-xs")}
          />
          <Button size="sm" variant="secondary" loading={busy === "config"} disabled={Boolean(busy)} onClick={onSaveCustomBinary}>
            Save path
          </Button>
          {localRt.config.llamaServerPath ? (
            <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={onClearCustomBinary}>
              Clear
            </Button>
          ) : null}
        </div>
      ) : null}
      {localRt.instances.length > 0 ? (
        <div className="border-t border-line bg-sunken/40 px-5 py-2.5">
          <p className="mb-1.5 text-2xs font-semibold uppercase tracking-wide text-muted">Resident GPU instances</p>
          <div className="flex flex-col gap-1.5">
            {localRt.instances.map((inst) => {
              const effCtx = inst.effectiveContextLength ?? inst.contextLength;
              const vramLabel =
                inst.estimatedVramMiB >= 1024
                  ? `${(inst.estimatedVramMiB / 1024).toFixed(1)} GB`
                  : `${Math.round(inst.estimatedVramMiB)} MiB`;
              const ctxLabel =
                inst.fitAdjusted && inst.requestedContextLength && inst.requestedContextLength !== effCtx
                  ? `${Math.round(effCtx / 1024)}K eff ctx (fit from ${Math.round(inst.requestedContextLength / 1024)}K)`
                  : `${Math.round(effCtx / 1024)}K eff ctx`;
              return (
                <div key={inst.instanceId} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="font-medium text-fg [overflow-wrap:anywhere]">{inst.modelId}</span>
                    {inst.status === "starting" ? (
                      <StatusPill tone="warn" pulsing>Loading...</StatusPill>
                    ) : inst.activeRequests > 0 ? (
                      <StatusPill tone="ok">{`Busy (${inst.activeRequests} active)`}</StatusPill>
                    ) : (
                      <StatusPill tone="ok">
                        {inst.gpuIds.length > 0 ? `Loaded · GPU ${inst.gpuIds.join("+")}` : "Loaded · CPU/Metal"}
                      </StatusPill>
                    )}
                    <StatusPill tone="neutral">{inst.backend}</StatusPill>
                    {inst.sharedSibling ? <StatusPill tone="neutral">Shared</StatusPill> : null}
                    <span className="text-2xs text-muted tabular-nums">
                      {`${vramLabel} · ${ctxLabel} · ${inst.parallelSlots} slot${inst.parallelSlots === 1 ? "" : "s"} · :${inst.port}`}
                    </span>
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    loading={busy === `unload:${inst.modelId}`}
                    disabled={Boolean(busy)}
                    onClick={() => onUnloadModel(inst.modelId)}
                  >
                    Unload
                  </Button>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
      {visibleModels.map((m) => {
        const resident = localRt.instances.find(
          (inst) => inst.modelId === m.id || inst.canonicalId === m.canonicalId || inst.aliases.includes(m.id),
        );
        const isLoading = busy === `load:${m.id}` || resident?.status === "starting";
        const pills = modelReadinessPills({
          ready: resident?.status === "ready",
          resident: Boolean(resident && resident.status === "ready"),
          loading: isLoading,
          residentGpus: resident?.gpuIds,
          activeRequests: resident?.activeRequests,
          queueDepth: !resident ? localRt.queueDepth : undefined,
          effectiveContextLength: resident ? (resident.effectiveContextLength ?? resident.contextLength) : undefined,
          estimatedVramMiB: resident?.estimatedVramMiB,
        });
        const gpuOptions =
          localRt.hardware.gpus.length > 1
            ? [
                { value: "auto", label: "Auto GPU" },
                ...localRt.hardware.gpus.map((g) => ({ value: String(g.index), label: `GPU ${g.index}` })),
                { value: localRt.hardware.gpus.map((g) => g.index).join(","), label: "All GPUs" },
              ]
            : [];
        return (
          <Row
            key={m.id}
            label={
              <span className="inline-flex min-w-0 flex-wrap items-center gap-2">
                <span className="[overflow-wrap:anywhere]">{m.displayName}</span>
                {pills.map((pill) => (
                  <StatusPill
                    key={pill.label}
                    pulsing={pill.tone === "loading"}
                    tone={
                      pill.tone === "ready" || pill.tone === "busy"
                        ? "ok"
                        : pill.tone === "loading" || pill.tone === "queued"
                          ? "warn"
                          : "neutral"
                    }
                  >
                    {pill.label}
                  </StatusPill>
                ))}
                {!resident ? <StatusPill tone="neutral">{m.backend}</StatusPill> : null}
                {m.hasVision ? <StatusPill tone="neutral">Vision</StatusPill> : null}
                {m.hasMtp ? <StatusPill tone="neutral">MTP</StatusPill> : null}
              </span>
            }
            description={m.description}
          >
            <div className="flex flex-wrap items-center gap-2">
              {!resident && gpuOptions.length > 0 ? (
                <Pick
                  value={gpuPickByModel[m.id] ?? "auto"}
                  disabled={Boolean(busy)}
                  onChange={(val) => onGpuPickChange(m.id, val)}
                  options={gpuOptions}
                />
              ) : null}
              {resident ? (
                <Button
                  size="sm"
                  variant="ghost"
                  loading={busy === `unload:${m.id}`}
                  disabled={Boolean(busy)}
                  onClick={() => onUnloadModel(m.id)}
                >
                  Unload
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  loading={busy === `load:${m.id}`}
                  disabled={Boolean(busy)}
                  onClick={() => onLoadModel(m.id)}
                >
                  Load
                </Button>
              )}
            </div>
          </Row>
        );
      })}
      {updateInfo?.recommendedAssetUrl && updateInfo.updateAvailable ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-sunken/30 px-6 py-2.5 text-xs text-muted">
          <span>
            Available llama.cpp release:{" "}
            <a className="underline" href={updateInfo.releaseUrl ?? updateInfo.recommendedAssetUrl} target="_blank" rel="noreferrer">
              {updateInfo.latestTag} ({updateInfo.recommendedAssetName})
            </a>
          </span>
          {localRt.config.channel !== "custom" ? (
            <Button size="sm" variant="secondary" loading={busy === "install"} disabled={Boolean(busy)} onClick={onInstallUpdate}>
              Install {updateInfo.latestTag}
            </Button>
          ) : null}
        </div>
      ) : null}
      {note ? (
        <div className="border-t border-line px-6 py-2.5 text-xs text-muted">{note}</div>
      ) : null}
    </Section>
  );
}

export function ProvidersSettings() {
  const controller = useController();
  const providers = useApp((s) => s.providers);
  const ambientKeyOverrides = useApp((s) => s.ambientKeyOverrides);
  const activeProject = useApp((s) => projectForCwd(s.projects, s.prefs.lastProject) ?? s.projects[0] ?? null);
  const [addingCliFor, setAddingCliFor] = useState<ProviderView | null>(null);
  const [apiModalOpen, setApiModalOpen] = useState(false);
  const [editingApi, setEditingApi] = useState<ProviderAccountView | null>(null);
  const [acpModalOpen, setAcpModalOpen] = useState(false);
  const [fleet, setFleet] = useState<CompanionFleetSnapshot | null>(null);
  const [syncingFleet, setSyncingFleet] = useState(false);
  const [fleetStatus, setFleetStatus] = useState<string | null>(null);
  const storeLocalRt = useApp((s) => s.localRuntime);
  const localRtRev = useApp((s) => s.localRuntimeRev);
  const [localRt, setLocalRt] = useState<LocalRuntimeStatusView | null>(storeLocalRt);
  const [localRtBusy, setLocalRtBusy] = useState<string | null>(null);
  const [localRtNote, setLocalRtNote] = useState<string | null>(null);
  const [localRtUpdate, setLocalRtUpdate] = useState<LocalRuntimeUpdateCheckView | null>(null);
  const [gpuPickByModel, setGpuPickByModel] = useState<Record<string, string>>({});
  const [customBinDraft, setCustomBinDraft] = useState(storeLocalRt?.config.llamaServerPath ?? "");

  useEffect(() => {
    if (storeLocalRt) {
      setLocalRt(storeLocalRt);
    }
  }, [storeLocalRt]);

  useEffect(() => {
    void controller.loadProviders?.();
  }, [controller]);

  useEffect(() => {
    let active = true;
    controller.client?.companion?.<CompanionFleetSnapshot>("GET", "/fleet").then(
      (snap) => { if (active) setFleet(snap); },
      () => {},
    );
    if (controller.loadLocalRuntimeStatus) {
      void controller.loadLocalRuntimeStatus(false).then((snap) => {
        if (active && snap) {
          setLocalRt(snap);
          setCustomBinDraft((prev) => prev || (snap.config.llamaServerPath ?? ""));
        }
      });
    } else {
      controller.client?.localRuntime?.<LocalRuntimeStatusView>("GET", "/status").then(
        (snap) => {
          if (active) {
            setLocalRt(snap);
            setCustomBinDraft((prev) => prev || (snap.config.llamaServerPath ?? ""));
          }
        },
        () => {},
      );
    }
    return () => { active = false; };
  }, [controller, localRtRev]);

  if (providers === null) {
    return null;
  }

  const cliProviders = providers.filter(
    (p) => p.id !== "muse" && p.id !== "api" && !p.id.startsWith("acp:") && p.id !== "acp-custom",
  );
  const apiProvider = providers.find((p) => p.id === "api");
  const customAcpProviders = providers.filter((p) => p.id.startsWith("acp:") || p.id === "acp-custom");
  const ambientVars = [...new Set(Object.values(ambientKeyOverrides).flat())];

  async function syncMachines() {
    if (syncingFleet) return;
    setSyncingFleet(true);
    setFleetStatus(null);
    try {
      if (controller.client?.syncCompanionFleet) {
        const res = await controller.client.syncCompanionFleet();
        setFleet(res.fleet);
        await controller.loadProviders?.(false);
        setFleetStatus(
          res.syncedAccounts.length > 0
            ? `Synced ${res.syncedAccounts.length} remote machine${res.syncedAccounts.length === 1 ? "" : "s"}.`
            : "Machines refreshed.",
        );
      } else if (controller.client?.companion) {
        const snap = await controller.client.companion<CompanionFleetSnapshot>("GET", "/fleet");
        setFleet(snap);
        await controller.loadProviders?.(true);
      }
    } catch (err) {
      setFleetStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncingFleet(false);
    }
  }

  async function shareLocalMachine() {
    if (!controller.client?.companion || syncingFleet) return;
    setSyncingFleet(true);
    setFleetStatus(null);
    try {
      await controller.client.companion("POST", "/connectivity/tunnel", { action: "start", mode: "tailscale" });
      const snap = await controller.client.companion<CompanionFleetSnapshot>("GET", "/fleet");
      setFleet(snap);
      setFleetStatus("This machine is now shared over your private Tailscale network.");
    } catch (err) {
      setFleetStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncingFleet(false);
    }
  }

  async function useMachineForThreads(machine: DiscoveredFleetMachine) {
    const srv =
      machine.modelServers.find((s) => s.kind === "ancilla-mesh" && s.reachable) ??
      machine.modelServers.find((s) => s.reachable && (!s.requiresAuth || machine.isSelf));
    if (!srv || syncingFleet) return;
    setSyncingFleet(true);
    setFleetStatus(null);
    try {
      if (machine.isSelf) {
        if (controller.client?.syncCompanionFleet) {
          const res = await controller.client.syncCompanionFleet();
          setFleet(res.fleet);
        }
        await controller.loadProviders?.(false);
        await controller.setThreadProvider("api", "api-mesh-local");
        setFleetStatus(`New threads now use ${machine.hostname} (${srv.activeModel ?? srv.models[0] ?? "local mesh"}).`);
        return;
      }
      const slug =
        machine.hostname
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "")
          .slice(0, 40) || "machine";
      const isMesh = srv.kind === "ancilla-mesh";
      const id = isMesh ? `api-mesh-${slug}` : `api-tailnet-${slug}-${srv.kind}`.slice(0, 56);
      const gpus = machine.hardware?.gpus ?? [];
      let label = isMesh ? machine.hostname : `${machine.hostname} · ${srv.label.replace(/\s*\(local\)$/i, "")}`;
      if (isMesh && gpus.length > 0) {
        const gpuName = gpus[0]!.name.replace(/^NVIDIA GeForce /i, "");
        label = gpus.length > 1 ? `${machine.hostname} (${gpus.length}× ${gpuName})` : `${machine.hostname} (${gpuName})`;
      }
      const defaultModelId = srv.activeModel ?? srv.models[0] ?? "qwen4";
      const customModels = srv.models.filter((m) => m !== defaultModelId);
      const saved = await controller.saveProviderAccount(null, {
        id,
        upsert: true,
        providerId: "api",
        name: label,
        apiKind: "openai",
        apiBaseUrl: srv.baseUrl,
        defaultModelId,
        customModels,
      });
      if (saved) {
        await controller.setThreadProvider("api", saved.id);
        setFleetStatus(`New threads now use ${saved.name} (${defaultModelId}).`);
      }
    } catch (err) {
      setFleetStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncingFleet(false);
    }
  }

  async function scanLocalRuntime() {
    if (!controller.client?.localRuntime || localRtBusy) return;
    setLocalRtBusy("scan");
    setLocalRtNote(null);
    try {
      const snap = await controller.client.localRuntime<LocalRuntimeStatusView>("POST", "/scan", {});
      setLocalRt(snap);
      void controller.loadProviders?.(false);
      setLocalRtNote(`Scanned ${snap.hfCacheDir} — ${snap.models.length} runnable model entry${snap.models.length === 1 ? "" : " entries"} found.`);
    } catch (err) {
      setLocalRtNote(err instanceof Error ? err.message : String(err));
    } finally {
      setLocalRtBusy(null);
    }
  }

  async function loadLocalRuntimeModel(modelId: string) {
    if ((!controller.loadLocalRuntimeModel && !controller.client?.localRuntime) || localRtBusy) return;
    setLocalRtBusy(`load:${modelId}`);
    setLocalRtNote(null);
    try {
      const pick = gpuPickByModel[modelId] ?? "auto";
      const gpuIds =
        pick === "auto"
          ? undefined
          : pick.split(",").map((s) => Number.parseInt(s, 10)).filter((n) => Number.isInteger(n) && n >= 0);
      if (controller.loadLocalRuntimeModel) {
        await controller.loadLocalRuntimeModel({
          model: modelId,
          ...(gpuIds && gpuIds.length > 0 ? { gpuIds } : {}),
        });
      } else {
        const res = await controller.client!.localRuntime!<{ ok: boolean; status: LocalRuntimeStatusView }>("POST", "/load", {
          model: modelId,
          ...(gpuIds && gpuIds.length > 0 ? { gpuIds } : {}),
        });
        setLocalRt(res.status);
      }
      void controller.loadProviders?.(false);
      setLocalRtNote(`Loaded ${modelId} natively${gpuIds && gpuIds.length > 0 ? ` on GPU ${gpuIds.join("+")}` : ""}.`);
    } catch (err) {
      setLocalRtNote(err instanceof Error ? err.message : String(err));
    } finally {
      setLocalRtBusy(null);
    }
  }

  async function unloadLocalRuntimeModel(modelId: string | null) {
    if ((!controller.unloadLocalRuntimeModel && !controller.client?.localRuntime) || localRtBusy) return;
    setLocalRtBusy(modelId ? `unload:${modelId}` : "unload:all");
    setLocalRtNote(null);
    try {
      if (controller.unloadLocalRuntimeModel) {
        await controller.unloadLocalRuntimeModel(modelId ? { model: modelId } : { all: true });
      } else {
        const res = await controller.client!.localRuntime!<{ ok: boolean; status: LocalRuntimeStatusView }>("POST", "/unload", modelId ? { model: modelId } : { all: true });
        setLocalRt(res.status);
      }
      void controller.loadProviders?.(false);
      setLocalRtNote(modelId ? `Unloaded ${modelId}.` : "Unloaded idle local models.");
    } catch (err) {
      setLocalRtNote(err instanceof Error ? err.message : String(err));
    } finally {
      setLocalRtBusy(null);
    }
  }

  async function checkLocalRuntimeUpdate() {
    if (!controller.client?.localRuntime || localRtBusy) return;
    setLocalRtBusy("update");
    setLocalRtNote(null);
    try {
      const res = await controller.client.localRuntime<LocalRuntimeUpdateCheckView>("POST", "/updates/check", {});
      setLocalRtUpdate(res);
      setLocalRtNote(
        res.ok
          ? res.updateAvailable
            ? `Update available: ${res.latestTag ?? "newer build"} (current: ${res.currentVersion ?? "not installed"}).`
            : `Runtime is up to date (${res.currentVersion ?? res.pinnedTag}).`
          : res.error ?? "Could not check runtime updates.",
      );
    } catch (err) {
      setLocalRtNote(err instanceof Error ? err.message : String(err));
    } finally {
      setLocalRtBusy(null);
    }
  }

  async function installLocalRuntimeUpdate() {
    if (!controller.client?.localRuntime || localRtBusy) return;
    setLocalRtBusy("install");
    setLocalRtNote(null);
    try {
      const channel = localRt?.config.channel === "latest" ? "latest" : "stable";
      const res = await controller.client.localRuntime<{
        ok: boolean;
        install: { tag: string; binaryPath: string };
        status: LocalRuntimeStatusView;
      }>("POST", "/updates/install", { channel });
      setLocalRt(res.status);
      setLocalRtUpdate(null);
      void controller.loadProviders?.(false);
      setLocalRtNote(`Installed llama.cpp ${res.install.tag} to ${res.install.binaryPath}.`);
    } catch (err) {
      setLocalRtNote(err instanceof Error ? err.message : String(err));
    } finally {
      setLocalRtBusy(null);
    }
  }

  async function updateCohostPolicy(policy: "auto" | "prefer-speed" | "always-evict") {
    if (!controller.client?.localRuntime || localRtBusy) return;
    setLocalRtBusy("policy");
    try {
      const snap = await controller.client.localRuntime<LocalRuntimeStatusView>("PATCH", "/config", { cohostPolicy: policy });
      setLocalRt(snap);
      setLocalRtNote(`Multi-GPU placement policy set to "${policy}".`);
    } catch (err) {
      setLocalRtNote(err instanceof Error ? err.message : String(err));
    } finally {
      setLocalRtBusy(null);
    }
  }

  async function updateRuntimeChannel(channel: "stable" | "latest" | "custom") {
    if (!controller.client?.localRuntime || localRtBusy) return;
    setLocalRtBusy("config");
    setLocalRtNote(null);
    try {
      const snap = await controller.client.localRuntime<LocalRuntimeStatusView>("PATCH", "/config", {
        channel,
        ...(channel !== "custom" ? { llamaServerPath: null } : {}),
      });
      setLocalRt(snap);
      setCustomBinDraft(snap.config.llamaServerPath ?? "");
      setLocalRtUpdate(null);
      void controller.loadProviders?.(false);
      setLocalRtNote(`Runtime channel switched to "${channel}".`);
    } catch (err) {
      setLocalRtNote(err instanceof Error ? err.message : String(err));
    } finally {
      setLocalRtBusy(null);
    }
  }

  async function saveCustomBinaryPath(pathValue: string | null) {
    if (!controller.client?.localRuntime || localRtBusy) return;
    setLocalRtBusy("config");
    setLocalRtNote(null);
    try {
      const trimmed = pathValue?.trim() || null;
      const snap = await controller.client.localRuntime<LocalRuntimeStatusView>("PATCH", "/config", {
        llamaServerPath: trimmed,
        ...(trimmed ? { channel: "custom" } : {}),
      });
      setLocalRt(snap);
      setCustomBinDraft(snap.config.llamaServerPath ?? "");
      void controller.loadProviders?.(false);
      setLocalRtNote(
        trimmed
          ? snap.llamaBinary.available
            ? `Custom llama-server active: ${snap.llamaBinary.path}`
            : `Custom path saved, but probe failed: ${snap.llamaBinary.error ?? "not executable"}`
          : "Cleared custom binary override.",
      );
    } catch (err) {
      setLocalRtNote(err instanceof Error ? err.message : String(err));
    } finally {
      setLocalRtBusy(null);
    }
  }

  return (
    <>
      <Section title="AI subscriptions">
        <Row
          label="Connected subscriptions"
          description="Use ChatGPT Plus/Pro, Claude Pro/Max, Google AI Pro/Ultra, GitHub Copilot, Kimi, Qwen, OpenCode, or Meta Muse. Just sign in — Ancilla sets up each vendor's official runtime automatically and never reads or copies OAuth tokens."
        >
          <Button size="sm" variant="secondary" onClick={() => void controller.loadProviders(true)}>
            <ArrowsClockwiseIcon size={13} /> Refresh
          </Button>
        </Row>
        {ambientVars.length > 0 ? (
          <div className="border-t border-line px-4 py-3">
            <div className="rounded-lg border border-line bg-warn-soft p-3 text-xs leading-relaxed text-warn-text">
              <p className="flex items-center gap-2 font-medium">
                <WarningIcon size={14} /> Ambient API keys detected ({ambientVars.join(", ")})
              </p>
              <p className="mt-1">
                Ancilla automatically strips pay-as-you-go API environment variables when spawning subscription CLIs so your turns bill to your flat-rate subscription instead of per-token API keys. To use an API key directly, add it under Direct API &amp; local models below or enable env keys on a CLI profile.
              </p>
            </div>
          </div>
        ) : null}
        {cliProviders.map((provider) => {
          const canAutoProvision = provider.autoProvision === true;
          const canConnect = provider.binary.available || canAutoProvision;
          const badge = authBadge(provider.defaultAuth, provider.binary.available, canAutoProvision);
          const accounts = provider.accounts.filter(isProviderAccount);
          const isAuthenticated = provider.binary.available && provider.defaultAuth?.state === "authenticated";
          const description = provider.binary.available
            ? `${provider.subscriptionSummary}.${
                provider.defaultAuth?.email
                  ? ` Signed in as ${provider.defaultAuth.email}.`
                  : provider.binary.managed
                    ? " Managed automatically by Ancilla."
                    : ` Ready at ${provider.binary.binaryPath ?? provider.binaryName ?? provider.id}.`
              }`
            : canAutoProvision
              ? `${provider.subscriptionSummary}. Sign in with ${provider.vendorName} — Ancilla sets up everything automatically.`
              : `${provider.subscriptionSummary}.`;
          return (
            <div key={provider.id} className="border-t border-line">
              <Row
                label={
                  <span className="inline-flex flex-wrap items-center gap-2">
                    <span>{provider.displayName}</span>
                    <StatusPill tone={badge.tone}>{badge.label}</StatusPill>
                  </span>
                }
                description={description}
              >
                <div className="flex flex-wrap items-center gap-2">
                  {canConnect ? (
                    <>
                      <Button
                        size="sm"
                        variant={isAuthenticated ? "secondary" : "primary"}
                        onClick={() => void controller.beginProviderLogin(provider.id, null)}
                      >
                        <SignInIcon size={13} />{" "}
                        {isAuthenticated ? "Sign in again" : provider.binary.available ? "Sign in" : "Connect"}
                      </Button>
                      <Button size="sm" variant="secondary" onClick={() => setAddingCliFor(provider)}>
                        <PlusIcon size={13} /> Add profile
                      </Button>
                    </>
                  ) : provider.installDocsUrl ? (
                    <a
                      href={provider.installDocsUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-sunken px-2.5 text-xs font-medium text-fg transition-colors hover:bg-hover shadow-well"
                    >
                      Setup guide <ArrowSquareOutIcon size={12} />
                    </a>
                  ) : null}
                </div>
              </Row>
              {accounts.map((acct) => {
                const acctBadge = authBadge(acct.auth, provider.binary.available, canAutoProvision);
                return (
                  <div key={acct.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-line/60 bg-sunken/40 px-5 py-2.5">
                    <div className="min-w-0 flex-1">
                      <p className="flex items-center gap-2 text-xs font-medium text-fg">
                        <span>{acct.name}</span>
                        <StatusPill tone={acctBadge.tone}>{acctBadge.label}</StatusPill>
                        {acct.stripAmbientKeys === false ? <StatusPill tone="neutral">Env keys allowed</StatusPill> : null}
                      </p>
                      {acct.auth?.summary ? <p className="mt-0.5 text-2xs text-muted">{acct.auth.summary}</p> : null}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          void controller.saveProviderAccount(acct.id, {
                            name: acct.name,
                            stripAmbientKeys: acct.stripAmbientKeys === false,
                          })
                        }
                      >
                        {acct.stripAmbientKeys === false ? "Block env keys" : "Allow env keys"}
                      </Button>
                      {canConnect ? (
                        <Button size="sm" variant="secondary" onClick={() => void controller.beginProviderLogin(provider.id, acct.id)}>
                          <SignInIcon size={12} /> Sign in
                        </Button>
                      ) : null}
                      <Button size="sm" variant="ghost" onClick={() => void controller.removeProviderAccount(acct.id)}>
                        <TrashIcon size={12} /> Remove
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          );
        })}
      </Section>

      {localRt ? (
        <LocalRuntimeSection
          localRt={localRt}
          busy={localRtBusy}
          note={localRtNote}
          updateInfo={localRtUpdate}
          gpuPickByModel={gpuPickByModel}
          customBinDraft={customBinDraft}
          onGpuPickChange={(modelId, val) => setGpuPickByModel((prev) => ({ ...prev, [modelId]: val }))}
          onCustomBinDraftChange={setCustomBinDraft}
          onScan={() => void scanLocalRuntime()}
          onCheckUpdates={() => void checkLocalRuntimeUpdate()}
          onInstallUpdate={() => void installLocalRuntimeUpdate()}
          onLoadModel={(modelId) => void loadLocalRuntimeModel(modelId)}
          onUnloadModel={(modelId) => void unloadLocalRuntimeModel(modelId)}
          onCohostPolicyChange={(policy) => void updateCohostPolicy(policy)}
          onChannelChange={(channel) => void updateRuntimeChannel(channel)}
          onSaveCustomBinary={() => void saveCustomBinaryPath(customBinDraft)}
          onClearCustomBinary={() => void saveCustomBinaryPath(null)}
        />
      ) : null}

      {controller.client?.companion ? (
        <Section title="Connected machines (Tailscale)">
          <Row
            label="Use models from your other online machines"
            description={
              fleet?.tailscaleConnected
                ? `Signed in on Tailscale as ${fleet.accountLogin ?? fleet.accountName ?? "connected"}${fleet.tailnet ? ` · ${fleet.tailnet}` : ""}. Online machines running Ancilla share their GPU models automatically with no API key required.`
                : "Sign in to Tailscale on this device and your workstation to share GPU models automatically across all your machines."
            }
          >
            <Button size="sm" variant="secondary" loading={syncingFleet} onClick={() => void syncMachines()}>
              <ArrowsClockwiseIcon size={13} /> Sync machines
            </Button>
          </Row>
          {(fleet?.machines ?? []).map((machine) => {
            const meshServer = machine.modelServers.find((s) => s.kind === "ancilla-mesh" && s.reachable);
            const openServer =
              meshServer ??
              machine.modelServers.find((s) => s.reachable && (!s.requiresAuth || machine.isSelf));
            const authOnlyServer = !openServer ? machine.modelServers.find((s) => s.reachable && s.requiresAuth) : undefined;
            const gpus = machine.hardware?.gpus ?? [];
            const residentInstances = machine.residentInstances ?? openServer?.residentInstances ?? [];
            const peerQueueDepth = machine.queueDepth ?? openServer?.queueDepth ?? 0;
            return (
              <Row
                key={machine.id}
                label={
                  <span className="inline-flex flex-wrap items-center gap-2">
                    <span
                      className={`inline-block h-2 w-2 rounded-full ${machine.online ? "bg-emerald-500" : "bg-muted"}`}
                      aria-hidden="true"
                    />
                    <span>{machine.hostname}</span>
                    <StatusPill tone={machine.online ? "ok" : "neutral"}>
                      {machine.online ? "Online" : "Offline"}
                    </StatusPill>
                    {machine.isSelf ? <StatusPill tone="neutral">This machine</StatusPill> : null}
                    {meshServer || (machine.isSelf && openServer && openServer.models.length > 0) ? (
                      <StatusPill tone="ok">Auto-connected · No key needed</StatusPill>
                    ) : null}
                    {residentInstances.map((inst) => (
                      <StatusPill
                        key={`${machine.id}:${inst.modelId}`}
                        pulsing={inst.status === "starting"}
                        tone={inst.status === "starting" || inst.status === "unloading" ? "warn" : "ok"}
                      >
                        {`${inst.status === "starting" ? "Loading" : inst.activeRequests > 0 ? "Busy" : "Loaded"}: ${inst.modelId}${inst.gpuIds.length > 0 ? ` · GPU ${inst.gpuIds.join(",")}` : ""}`}
                      </StatusPill>
                    ))}
                    {peerQueueDepth > 0 ? <StatusPill tone="warn">{`${peerQueueDepth} queued`}</StatusPill> : null}
                  </span>
                }
                description={[
                  [machine.os, machine.tailscaleIp].filter(Boolean).join(" · "),
                  gpus.length > 0
                    ? gpus.map((g) => `${g.name} (${(g.memoryTotalMiB / 1024).toFixed(0)} GiB)`).join(" + ")
                    : null,
                  residentInstances.length > 0
                    ? `Resident: ${residentInstances
                        .map((inst) => {
                          const vram = inst.estimatedVramMiB >= 1024
                            ? `${(inst.estimatedVramMiB / 1024).toFixed(1)} GB`
                            : `${Math.round(inst.estimatedVramMiB)} MiB`;
                          return `${inst.modelId} (${vram})`;
                        })
                        .join(", ")}`
                    : null,
                  openServer && openServer.models.length > 0
                    ? `Models: ${openServer.models.slice(0, 8).join(", ")}${openServer.models.length > 8 ? "…" : ""}`
                    : authOnlyServer
                      ? "Ancilla mesh not detected yet — update Ancilla on this machine or click Sync machines to retry"
                      : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              >
                <div className="flex flex-wrap items-center gap-2">
                  {machine.isSelf && !machine.ancillaUrl ? (
                    <Button size="sm" variant="secondary" disabled={syncingFleet} onClick={() => void shareLocalMachine()}>
                      Share this machine
                    </Button>
                  ) : null}
                  {openServer && openServer.models.length > 0 ? (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={syncingFleet}
                      onClick={() => void useMachineForThreads(machine)}
                    >
                      <CheckCircleIcon size={13} /> Use for new threads
                    </Button>
                  ) : null}
                </div>
              </Row>
            );
          })}
          {fleetStatus ? (
            <div className="border-t border-line px-6 py-2.5 text-xs text-muted">{fleetStatus}</div>
          ) : null}
        </Section>
      ) : null}

      <Section title="Direct API & local models">
        <Row
          label="API keys, aggregators & local servers"
          description="Bring your own API key for OpenRouter, Venice, OpenAI, Anthropic, or Google Gemini, or point Ancilla at Ollama, LM Studio, llama.cpp, or vLLM on localhost with full workspace tools and approval gates."
        >
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setEditingApi(null);
              setApiModalOpen(true);
            }}
          >
            <PlusIcon size={13} /> Add endpoint
          </Button>
        </Row>
        {(apiProvider?.accounts ?? []).filter(isProviderAccount).map((acct) => {
          const locality = acct.id === "api-mesh-local" ? "local" : classifyEndpointLocality(acct.apiBaseUrl);
          const isActiveForProject =
            Boolean(activeProject) &&
            activeProject?.defaultProviderId === "api" &&
            activeProject?.defaultAccountId === acct.id;
          return (
            <Row
              key={acct.id}
              label={
                <span className="inline-flex flex-wrap items-center gap-2">
                  <span>{acct.name}</span>
                  <StatusPill tone="ok">{acct.apiKind ?? "openai"}</StatusPill>
                  {acct.hasApiKey ? (
                    <StatusPill tone="neutral">Key saved</StatusPill>
                  ) : locality === "local" ? (
                    <StatusPill tone="neutral">Local</StatusPill>
                  ) : locality === "lan" ? (
                    <StatusPill tone="neutral">LAN</StatusPill>
                  ) : locality === "tailnet" ? (
                    <StatusPill tone="neutral">Tailnet</StatusPill>
                  ) : (
                    <StatusPill tone="warn">Missing API key</StatusPill>
                  )}
                  {isActiveForProject && activeProject ? (
                    <StatusPill tone="ok">{`Active · ${activeProject.displayName}`}</StatusPill>
                  ) : null}
                </span>
              }
              description={[acct.apiBaseUrl, acct.defaultModelId ? `Default: ${acct.defaultModelId}` : null].filter(Boolean).join(" · ")}
            >
              <div className="flex flex-wrap items-center gap-2">
                {activeProject && !isActiveForProject ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void controller.setProjectDefaultAccount(activeProject.cwd, acct.id, "api")}
                  >
                    <CheckCircleIcon size={13} /> Use for {activeProject.displayName}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setEditingApi(acct);
                    setApiModalOpen(true);
                  }}
                >
                  <PencilSimpleIcon size={13} /> Edit
                </Button>
                <Button size="sm" variant="ghost" onClick={() => void controller.removeProviderAccount(acct.id)}>
                  <TrashIcon size={13} /> Remove
                </Button>
              </div>
            </Row>
          );
        })}
      </Section>

      <Section title="Custom ACP agents">
        <Row
          label="Agent Client Protocol (ACP)"
          description="Register any third-party or custom coding agent that speaks JSON-RPC 2.0 ACP over stdio."
        >
          <Button size="sm" variant="secondary" onClick={() => setAcpModalOpen(true)}>
            <PlusIcon size={13} /> Add ACP agent
          </Button>
        </Row>
        {customAcpProviders.flatMap((p) =>
          p.accounts.filter(isProviderAccount).map((acct) => (
            <Row
              key={acct.id}
              label={
                <span className="inline-flex items-center gap-2">
                  <span>{acct.name}</span>
                  <StatusPill tone={p.binary.available ? "ok" : "warn"}>
                    {p.binary.available ? "Ready" : "Binary not found"}
                  </StatusPill>
                </span>
              }
              description={`${acct.binaryPath ?? p.binaryName ?? p.id} ${(acct.customArgs ?? []).join(" ")}`.trim()}
            >
              <Button size="sm" variant="ghost" onClick={() => void controller.removeProviderAccount(acct.id)}>
                <TrashIcon size={13} /> Remove
              </Button>
            </Row>
          )),
        )}
      </Section>

      <AddCliProfileModal provider={addingCliFor} onOpenChange={(open) => !open && setAddingCliFor(null)} />
      <ApiEndpointModal
        open={apiModalOpen}
        editing={editingApi}
        onOpenChange={(open) => {
          setApiModalOpen(open);
          if (!open) {
            setEditingApi(null);
          }
        }}
      />
      <CustomAcpModal open={acpModalOpen} onOpenChange={setAcpModalOpen} />
    </>
  );
}
