import { useEffect, useMemo, useState, type ReactNode } from "react";
import { shallowEqual, useApp, useController } from "../../app/context.js";
import {
  MODEL_COPY,
  NO_CHOICE,
  choiceDetail,
  choiceName,
  modelMenu,
  modelPickLine,
  modelsKey,
  providerBadgeName,
  tryTypedModel,
  type ModelsScope,
} from "../../model/models.js";
import { clampResearchNumber } from "../../model/research.js";
import { publishedModelIds } from "../../model/pricing.js";
import { defaultModelForScope } from "../../model/store.js";
import type { AccountView, ModelOption, ModelsStatus, ProviderView } from "../../types.js";
import { ModelIdForm } from "../composer/Composer.js";
import { ArrowsClockwiseIcon, SignInIcon } from "../ui/icons.js";
import { Button, cn } from "../ui/primitives.js";
import { useGlide } from "../ui/glide.js";

/** Segmented options picker with responsive wrapping or smooth horizontal overflow. */
export function Pick<T extends string | number | null>({
  value,
  options,
  onChange,
  disabled = false,
  wrap = false,
  className,
}: {
  value: T;
  options: readonly { value: T; label: string; hint?: string }[];
  onChange: (selected: T) => void;
  disabled?: boolean;
  wrap?: boolean;
  className?: string;
}) {
  const isMultiRow = wrap === true || options.length > 5;
  const flowStyle = isMultiRow
    ? "flex-wrap"
    : "overflow-x-auto overscroll-x-contain [scrollbar-width:thin]";

  const row = useGlide<HTMLDivElement>();
  return (
    <div ref={row} className={cn("glide-row flex max-w-full min-w-0 items-center gap-1 rounded-xl border border-transparent bg-sunken/85 p-1 shadow-well", flowStyle, className)}>
      {options.map((item) => {
        const isChosen = item.value === value;
        const buttonTheme = isChosen
          ? "selected-control bg-raised text-fg shadow-[0_1px_2px_oklch(0_0_0/0.08)]"
          : "text-muted hover:text-fg";
        return (
          <button
            key={String(item.value)}
            disabled={disabled}
            aria-pressed={isChosen}
            onClick={() => onChange(item.value)}
            title={item.hint}
            type="button"
            className={cn(
              "h-[28px] shrink-0 rounded-lg px-2.5 text-xs font-medium whitespace-nowrap transition-colors duration-100 disabled:cursor-not-allowed disabled:opacity-40",
              buttonTheme,
            )}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

export function Section({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <section className="mt-7">
      <h2 className="mb-2.5 flex items-center gap-2 font-mono text-[11px] leading-4 font-semibold tracking-[0.07em] text-muted uppercase">
        <span className="size-1.5 rounded-full bg-brand/80" aria-hidden="true" />
        {title}
      </h2>
      <div className="plate overflow-hidden rounded-2xl">{children}</div>
    </section>
  );
}

export function Row({
  label,
  description,
  descriptionClassName,
  children,
}: {
  label: ReactNode;
  description?: string;
  descriptionClassName?: string;
  children?: ReactNode;
}) {
  const textTone = descriptionClassName ?? "text-muted";
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 groove-t px-5 py-3.5 first:border-t-0 first:shadow-none">
      <div className="min-w-[13rem] flex-1 basis-64">
        <p className="text-sm text-fg">{label}</p>
        {description ? <p className={cn("mt-0.5 text-xs text-pretty", textTone)}>{description}</p> : null}
      </div>
      {children ? <div className="min-w-0 w-full @min-[520px]:w-auto">{children}</div> : null}
    </div>
  );
}

/** Multi-provider model selector with catalog fallbacks, search filtering, and effort controls. */
export function ModelPick({
  value,
  onChange,
  full = false,
  tried,
  onTyped,
  scope,
  filter,
  museDefault,
}: {
  value: string | null;
  onChange: (modelId: string | null) => void;
  full?: boolean;
  tried?: boolean;
  onTyped?: (modelId: string) => Promise<boolean>;
  scope?: ModelsScope;
  filter?: string;
  museDefault?: boolean;
}) {
  const controller = useController();
  const models = useApp((s) => s.models);
  const accountModels = useApp((s) => s.accountModels);
  const modelsStatus = useApp((s) => s.modelsStatus);
  const accounts = useApp((s) => s.accounts);
  const providers = useApp((s) => s.providers);
  const providerAccounts = useApp((s) => s.providerAccounts);

  const activeScope = scope ?? {};
  const currentAccountId = activeScope.accountId ?? null;
  const isMuseProvider = !activeScope.providerId || activeScope.providerId === "muse";
  const scopedPreference = useApp((s) => defaultModelForScope(s.prefs, activeScope), shallowEqual);
  const fallbackTried = useApp((s) => s.prefs.defaultModelTried);
  const hasTried = tried ?? (full && (activeScope.providerId && activeScope.providerId !== "muse" ? scopedPreference.tried : fallbackTried));

  const resolvedAccountModels = useMemo(() => {
    if (!accountModels) return accountModels;
    const merged: Record<string, readonly ModelOption[]> = { ...accountModels };
    for (const [k, v] of Object.entries(accountModels)) {
      if (k.startsWith("prov:")) {
        const altKey = k.slice(5);
        if (!(altKey in merged)) merged[altKey] = v;
      } else {
        const provPrefix = `prov:${k}`;
        if (!(provPrefix in merged)) merged[provPrefix] = v;
      }
    }
    return merged;
  }, [accountModels]);

  const resolvedModelsStatus = useMemo(() => {
    if (!modelsStatus) return modelsStatus;
    const merged: Record<string, ModelsStatus> = { ...modelsStatus };
    for (const [k, v] of Object.entries(modelsStatus)) {
      if (k.startsWith("prov:")) {
        const altKey = k.slice(5);
        if (!(altKey in merged)) merged[altKey] = v;
      } else {
        const provPrefix = `prov:${k}`;
        if (!(provPrefix in merged)) merged[provPrefix] = v;
      }
    }
    return merged;
  }, [modelsStatus]);

  const menu = modelMenu(
    { models, accountModels: resolvedAccountModels, modelsStatus: resolvedModelsStatus, accounts, providers, providerAccounts },
    { scope: activeScope, accountId: currentAccountId, current: null, pref: value, plan: null, tried: hasTried, elsewhere: true },
  );

  const shouldShowMuseDefault = museDefault ?? (full && isMuseProvider && !activeScope.providerId);
  const statusLine = modelPickLine(menu, { museDefault: shouldShowMuseDefault });

  const candidateOptions = [
    ...menu.rows.map((row) => {
      const displayTitle = row.displayLabel ? (row.note ? `${row.displayLabel} (${row.note})` : row.displayLabel) : choiceName(row);
      const rowLabel = row.kind !== "default" && row.contributor ? `${displayTitle} · Contributor` : displayTitle;
      const rowHint = [row.isDefault ? (isMuseProvider ? "Muse's default" : "Default") : null, choiceDetail(row)].filter(Boolean).join(". ") || undefined;
      return { value: row.id, label: rowLabel, hint: rowHint };
    }),
    ...(full && isMuseProvider ? menu.published.map((m) => ({ value: m.id as string | null, label: m.label, hint: MODEL_COPY.notListed })) : []),
  ];

  const highlightedRow = menu.rows.find((row) => row.selected);
  const selectedModelId = highlightedRow
    ? highlightedRow.id
    : (candidateOptions.some((opt) => opt.value === value) ? value : NO_CHOICE);

  const [localQuery, setLocalQuery] = useState(filter ?? "");
  const searchFilter = filter !== undefined ? filter : localQuery;
  const scopeToken = modelsKey(activeScope);

  useEffect(() => {
    if (filter === undefined) {
      setLocalQuery("");
    }
  }, [scopeToken, filter]);

  const queryTerm = searchFilter.trim().toLowerCase();
  const visibleOptions = candidateOptions.length > 10 && queryTerm
    ? candidateOptions.filter((opt) => {
        if (opt.value === selectedModelId) return true;
        const matchesLabel = opt.label.toLowerCase().includes(queryTerm);
        const matchesValue = opt.value ? opt.value.toLowerCase().includes(queryTerm) : false;
        return matchesLabel || matchesValue;
      })
    : candidateOptions;

  const showRefreshAction = menu.mode === "error" || menu.mode === "empty" || full;
  const descriptionFooter = [menu.footer.line, menu.footer.builtIn ?? menu.footer.hint].filter(Boolean).join(". ");

  return (
    <div className="flex min-w-0 w-full flex-col items-end gap-1.5 @min-[520px]:w-auto">
      {menu.message ? (
        <p role={menu.mode === "error" ? "alert" : undefined} className="text-xs text-subtle [overflow-wrap:anywhere]">
          {menu.message}
        </p>
      ) : null}
      {menu.signIn ? (
        <Button
          size="sm"
          variant="primary"
          onClick={() => {
            const loginTarget = menu.signIn;
            if (!loginTarget) return;
            if (loginTarget.providerId && loginTarget.providerId !== "muse") {
              if (typeof controller.beginProviderLogin === "function") {
                void controller.beginProviderLogin(loginTarget.providerId, loginTarget.id);
              }
            } else if (typeof controller.beginLogin === "function") {
              void controller.beginLogin(loginTarget.id);
            }
          }}
        >
          <SignInIcon size={13} />
          {menu.signIn.actionLabel ?? MODEL_COPY.signInAction}
        </Button>
      ) : null}
      {candidateOptions.length > 10 ? (
        <input
          type="search"
          value={searchFilter}
          onChange={(ev) => setLocalQuery(ev.target.value)}
          placeholder="Filter models…"
          aria-label="Filter models"
          className="h-7 w-48 rounded-md bg-sunken px-2 text-xs text-fg placeholder:text-subtle outline-none focus-visible:ring-2 focus-visible:ring-focus shadow-well"
        />
      ) : null}
      {menu.showRows ? (
        <Pick<string | null>
          wrap={candidateOptions.length > 5}
          value={selectedModelId}
          options={visibleOptions}
          onChange={(pickedId) => {
            if (pickedId !== selectedModelId && pickedId !== NO_CHOICE) {
              onChange(pickedId);
            }
          }}
        />
      ) : null}
      {statusLine ? <p className="text-xs text-muted [overflow-wrap:anywhere]">{statusLine}</p> : null}
      {full
        ? menu.notes.map((entry) => (
            <p key={entry} className="text-xs text-subtle [overflow-wrap:anywhere]">
              {entry}
            </p>
          ))
        : null}
      {showRefreshAction ? (
        <Button
          size="sm"
          variant="secondary"
          disabled={menu.refreshing}
          onClick={() => {
            if (typeof controller.refreshModels === "function") {
              void controller.refreshModels({ ...activeScope, force: true });
            }
          }}
        >
          <ArrowsClockwiseIcon size={13} className={cn(menu.refreshing && "animate-spin")} />
          {menu.mode === "error" ? MODEL_COPY.retry : MODEL_COPY.refresh}
        </Button>
      ) : null}
      {full ? (
        <>
          {descriptionFooter ? <p className="text-xs text-subtle [overflow-wrap:anywhere]">{descriptionFooter}</p> : null}
          <div className="w-full @min-[520px]:w-72">
            <ModelIdForm
              label="Other model id"
              placeholder={isMuseProvider ? (publishedModelIds()[0] ?? "model-id") : "model-id"}
              onUse={(customId) => {
                if (onTyped) return onTyped(customId);
                if (activeScope && (activeScope.providerId || activeScope.accountId)) {
                  if (typeof controller.setDefaultModelForScope === "function") {
                    controller.setDefaultModelForScope(activeScope, customId, { typed: true });
                  }
                  return Promise.resolve(true);
                }
                return tryTypedModel(controller, customId);
              }}
            />
          </div>
        </>
      ) : null}
    </div>
  );
}

export function Num({
  value,
  min,
  max,
  step = 1,
  unit,
  label,
  onChange,
  disabled = false,
}: {
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  label: string;
  onChange: (value: number) => void;
  disabled?: boolean;
}) {
  const [editingValue, setEditingValue] = useState<string | null>(null);

  const commitChanges = () => {
    if (editingValue === null) return;
    const clamped = clampResearchNumber(editingValue, { min, max }, step);
    setEditingValue(null);
    if (clamped !== null && clamped !== value) {
      onChange(clamped);
    }
  };

  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted">
      <input
        type="number"
        min={min}
        max={max}
        step={step}
        value={editingValue ?? String(value)}
        disabled={disabled}
        aria-label={label}
        onChange={(ev) => setEditingValue(ev.currentTarget.value)}
        onBlur={commitChanges}
        onKeyDown={(ev) => {
          if (ev.key === "Enter") {
            ev.preventDefault();
            commitChanges();
          }
        }}
        className="h-7 w-16 rounded-md bg-sunken px-2 text-right text-xs text-fg tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-40 shadow-well"
      />
      {unit ? <span>{unit}</span> : null}
    </span>
  );
}

export interface ProviderAccountOption {
  value: string;
  label: string;
  hint?: string;
}

export function voiceProviderKey(brain: import("../../types.js").VoiceBrainSetting | undefined): string {
  if (!brain || brain.kind === "assistant") return "assistant";
  if (brain.kind === "none") return "none";
  if (brain.kind === "muse") return !brain.accountId && brain.model === null ? "assistant" : `muse::${brain.accountId ?? ""}`;
  if (brain.kind === "provider") return `${brain.providerId}::${brain.accountId ?? ""}`;
  return "custom";
}

export function buildProviderAccountOptions(
  accounts: readonly AccountView[] | null,
  providers: readonly ProviderView[] | null,
  cfg: {
    includeFollowAssistant?: boolean;
    includeFollowProject?: boolean;
    includeCustom?: boolean;
    includeNone?: boolean;
    defaultMuseLabel?: string;
    customLabel?: string;
    currentValue?: string;
  } = {},
): ProviderAccountOption[] {
  const optionsList: ProviderAccountOption[] = [];

  if (cfg.includeFollowAssistant) {
    optionsList.push({
      value: "assistant",
      label: "Follow assistant",
      hint: "Uses the same provider and model configured for the assistant",
    });
  }

  if (cfg.includeFollowProject) {
    optionsList.push({
      value: "project",
      label: "Follow project",
      hint: "Uses whichever provider and model the active project or thread uses",
    });
  }

  const alternativeProviders = (providers ?? []).filter((item) => {
    if (item.id === "muse") return false;
    return item.id === "api" ? item.accounts.length > 0 : item.binary.available || item.accounts.length > 0;
  });

  const museProvider = (providers ?? []).find((item) => item.id === "muse") ?? null;
  const includeMuse =
    providers === null ||
    museProvider === null ||
    museProvider.binary.available ||
    (accounts?.length ?? 0) > 0 ||
    alternativeProviders.length === 0 ||
    cfg.currentValue === "muse::";

  if (includeMuse) {
    const museFallbackLabel = cfg.defaultMuseLabel ?? (alternativeProviders.length > 0 ? "Meta Muse · Default login" : "Meta Muse");
    optionsList.push({
      value: "muse::",
      label: museFallbackLabel,
      hint: "Your Muse subscription",
    });
  }

  for (const acct of accounts ?? []) {
    optionsList.push({
      value: `muse::${acct.id}`,
      label: `Meta Muse · ${acct.name}`,
      hint: acct.hasLogin ? (acct.email ?? "Signed in") : "Not signed in",
    });
  }

  for (const prov of alternativeProviders) {
    if (prov.id === "api") continue;

    if (!prov.id.startsWith("acp:") && prov.binary.available) {
      const authHint = prov.defaultAuth?.summary ?? (prov.defaultAuth?.state === "authenticated" ? "Signed in" : "Sign in in Settings");
      optionsList.push({
        value: `${prov.id}::`,
        label: prov.displayName,
        hint: authHint,
      });
    }

    for (const subAcct of prov.accounts) {
      if ("providerId" in subAcct) {
        const subHint = subAcct.auth?.summary ?? (subAcct.auth?.state === "authenticated" ? "Signed in" : undefined);
        optionsList.push({
          value: `${prov.id}::${subAcct.id}`,
          label: `${providerBadgeName(prov.id)} · ${subAcct.name}`,
          hint: subHint,
        });
      }
    }
  }

  const apiEntry = (providers ?? []).find((p) => p.id === "api");
  if (apiEntry) {
    for (const acct of apiEntry.accounts) {
      if ("providerId" in acct) {
        optionsList.push({
          value: `api::${acct.id}`,
          label: `API · ${acct.name}`,
          hint: acct.apiBaseUrl ?? undefined,
        });
      }
    }
  }

  if (cfg.includeCustom) {
    optionsList.push({
      value: "custom",
      label: cfg.customLabel ?? "Custom endpoint",
      hint: "Hosted providers (Anthropic, OpenAI, Gemini) or a local server",
    });
  }

  if (cfg.includeNone) {
    optionsList.push({
      value: "none",
      label: "None",
      hint: "Turn voice answering off",
    });
  }

  return optionsList;
}
