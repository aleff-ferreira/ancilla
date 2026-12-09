import {
  RuntimeBusyError,
  RuntimeModelNotFoundError,
  RuntimeValidationError,
  type LocalRuntimeManager,
} from "./manager.js";
import type { LocalRuntimeConfig } from "./catalog.js";

export const LOCAL_RUNTIME_PREFIX = "/api/local-runtime";

export function isLocalRuntimePath(path: string): boolean {
  return path === LOCAL_RUNTIME_PREFIX || path.startsWith(`${LOCAL_RUNTIME_PREFIX}/`);
}

export interface LocalRuntimeRouteRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: () => Promise<Record<string, unknown>>;
}

export interface LocalRuntimeRouteReply {
  status: number;
  body: unknown;
}

export async function handleLocalRuntimeRoute(
  manager: LocalRuntimeManager,
  req: LocalRuntimeRouteRequest,
  opts: {
    isServerAuthorized: boolean;
    onCatalogChanged?: () => Promise<void> | void;
  },
): Promise<LocalRuntimeRouteReply | null> {
  if (!isLocalRuntimePath(req.path)) return null;
  if (!opts.isServerAuthorized) {
    return {
      status: 403,
      body: { error: "Only an authenticated desktop/admin session may manage the local inference runtime.", kind: "forbidden" },
    };
  }

  const sub = req.path.slice(LOCAL_RUNTIME_PREFIX.length);
  const method = req.method.toUpperCase();

  try {
    if (method === "GET" && (sub === "" || sub === "/status")) {
      const refresh = req.query.get("refresh") === "1" || req.query.get("refresh") === "true";
      return { status: 200, body: await manager.status({ refresh }) };
    }

    if (method === "POST" && sub === "/scan") {
      const status = await manager.scan();
      await opts.onCatalogChanged?.();
      return { status: 200, body: status };
    }

    if (method === "PATCH" && sub === "/config") {
      const patch = (await req.body()) as Partial<LocalRuntimeConfig>;
      const status = await manager.updateConfig(patch);
      await opts.onCatalogChanged?.();
      return { status: 200, body: status };
    }

    if (method === "POST" && sub === "/load") {
      const body = await req.body();
      const model = typeof body["model"] === "string" ? body["model"].trim() : "";
      if (!model) {
        return { status: 400, body: { error: "model is required.", kind: "invalid" } };
      }
      let gpuIds: number[] | null | undefined;
      if (body["gpuIds"] === null) {
        gpuIds = null;
      } else if (Array.isArray(body["gpuIds"])) {
        const parsed = body["gpuIds"].filter((v): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0);
        if (body["gpuIds"].length > 0 && parsed.length !== body["gpuIds"].length) {
          return { status: 400, body: { error: "gpuIds must be an array of non-negative integer GPU indices.", kind: "invalid" } };
        }
        gpuIds = parsed;
      }
      const contextLength =
        typeof body["contextLength"] === "number" && Number.isFinite(body["contextLength"]) && body["contextLength"] >= 1024
          ? Math.trunc(body["contextLength"])
          : undefined;
      const parallelSlots =
        typeof body["parallelSlots"] === "number" && Number.isFinite(body["parallelSlots"]) && body["parallelSlots"] >= 1 && body["parallelSlots"] <= 16
          ? Math.trunc(body["parallelSlots"])
          : undefined;
      const kvCacheType =
        body["kvCacheType"] === "f16" || body["kvCacheType"] === "q8_0" || body["kvCacheType"] === "q4_0"
          ? body["kvCacheType"]
          : undefined;
      const keepExisting = body["keepExisting"] === true;

      const handle = await manager.ensureModelReady(model, {
        ...(gpuIds !== undefined ? { gpuIds } : {}),
        ...(contextLength !== undefined ? { contextLength } : {}),
        ...(parallelSlots !== undefined ? { parallelSlots } : {}),
        ...(kvCacheType ? { kvCacheType } : {}),
        ...(keepExisting ? { keepExisting } : {}),
      });
      await opts.onCatalogChanged?.();
      return {
        status: 200,
        body: {
          ok: true,
          instance: handle.instance,
          status: await manager.status({ refresh: false }),
        },
      };
    }

    if (method === "POST" && sub === "/unload") {
      const body = await req.body();
      const force = body["force"] === true;
      const all = body["all"] === true;
      const model = typeof body["model"] === "string" ? body["model"].trim() : "";
      if (all || !model) {
        const res = await manager.unloadAll({ force });
        await opts.onCatalogChanged?.();
        return { status: 200, body: { ok: true, ...res, status: await manager.status({ refresh: false }) } };
      }
      const res = await manager.unloadModel(model, { force });
      await opts.onCatalogChanged?.();
      return { status: 200, body: { ok: true, ...res, status: await manager.status({ refresh: false }) } };
    }

    if ((method === "GET" && sub === "/updates") || (method === "POST" && sub === "/updates/check")) {
      return { status: 200, body: await manager.checkUpdates() };
    }

    if (method === "POST" && sub === "/updates/install") {
      const body = await req.body();
      const channelRaw = body["channel"];
      const channel = channelRaw === "stable" || channelRaw === "latest" ? channelRaw : undefined;
      const res = await manager.installUpdate(channel ? { channel } : undefined);
      await opts.onCatalogChanged?.();
      return { status: 200, body: { ok: true, ...res } };
    }

    if (method === "GET" && sub === "/props") {
      const model = req.query.get("model");
      const res = await manager.fetchProps(model);
      return { status: res.status, body: res.body };
    }

    if (method === "GET" && sub === "/slots") {
      const model = req.query.get("model");
      const res = await manager.fetchSlots(model);
      return { status: res.status, body: res.body };
    }

    const slotMatch = /^\/slots\/(\d+)$/.exec(sub);
    if (method === "POST" && slotMatch) {
      const slotId = Number.parseInt(slotMatch[1]!, 10);
      const body = await req.body();
      const actionRaw = req.query.get("action") ?? (typeof body["action"] === "string" ? body["action"] : "");
      if (actionRaw !== "save" && actionRaw !== "restore" && actionRaw !== "erase") {
        return { status: 400, body: { error: 'action must be "save", "restore", or "erase".', kind: "invalid" } };
      }
      const model = req.query.get("model") ?? (typeof body["model"] === "string" ? body["model"] : null);
      const filename = typeof body["filename"] === "string" ? body["filename"] : undefined;
      const res = await manager.executeSlotAction({
        modelId: model,
        slotId,
        action: actionRaw,
        ...(filename ? { filename } : {}),
      });
      return { status: res.status, body: res.body };
    }

    return { status: 404, body: { error: "Unknown local runtime endpoint.", kind: "not_found" } };
  } catch (err) {
    if (err instanceof RuntimeBusyError || err instanceof RuntimeModelNotFoundError || err instanceof RuntimeValidationError) {
      return { status: err.status, body: { error: err.message } };
    }
    return { status: 500, body: { error: err instanceof Error ? err.message : String(err) } };
  }
}
