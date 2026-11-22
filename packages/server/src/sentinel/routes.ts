import type { AssistantReply, AssistantRequest } from "../assistant/routes.js";
import { ConflictError, NotFoundError, ValidationError } from "../errors.js";
import { OrderError } from "./order.js";
import { parseSettingsPatch, type SentinelService } from "./service.js";

/**
 * The Sentinel's HTTP surface, under `/api/assistant/desktop`: what it sees and has concluded, the history by day, the audit and
 * a check of its chain, the settings, and the standing order with its approval. Like the assistant's it is a function from a request to a reply; authentication,
 * host checks and CORS are in front of it, for every `/api` request.
 */

const PREFIX = "/api/assistant/desktop";

export function isSentinelPath(path: string): boolean {
  return path === PREFIX || path.startsWith(`${PREFIX}/`);
}

/** An error a handler raised, as the reply that says so; an error that is not one of ours is raised again. */
export function failure(error: unknown): AssistantReply {
  if (error instanceof ValidationError || error instanceof OrderError) return { status: 400, body: { error: error.message, kind: "invalid", field: error.field } };
  if (error instanceof ConflictError) return { status: 409, body: { error: error.message, kind: "conflict" } };
  if (error instanceof NotFoundError) return { status: 404, body: { error: error.message, kind: "not_found" } };
  throw error;
}

function wholeNumber(text: string | null, fallback: number, min: number, max: number): number {
  const value = Number(text ?? fallback);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
}

export async function handleSentinel(service: SentinelService, req: AssistantRequest): Promise<AssistantReply> {
  const sub = req.path.slice(PREFIX.length);
  try {
    if (req.method === "GET" && sub === "") return { status: 200, body: service.status() };
    // The settings and whether this machine can be watched: all a screen needs to show the switches (the host answers this from the saved file when no Sentinel is running).
    if (req.method === "GET" && sub === "/settings") return { status: 200, body: { settings: service.settings(), supported: service.supported() } };
    if (req.method === "PATCH" && sub === "/settings") return { status: 200, body: { settings: service.setSettings(parseSettingsPatch(await req.body())) } };
    if (req.method === "GET" && sub === "/findings") {
      const since = req.query.get("since");
      const options: { open?: boolean; since?: number; limit?: number } = { limit: wholeNumber(req.query.get("limit"), 100, 1, 500) };
      if (req.query.get("open") === "1") options.open = true;
      if (since !== null && Number.isFinite(Number(since))) options.since = Number(since);
      return { status: 200, body: { findings: service.findings(options) } };
    }
    if (req.method === "GET" && sub === "/digest") return { status: 200, body: { digest: service.digest() } };
    // The networks the order can be told to keep: the connected one and the ones the Wi-Fi log mentions. Read only.
    if (req.method === "GET" && sub === "/profiles") return { status: 200, body: service.wifiProfiles() };
    if (req.method === "GET" && sub === "/history") {
      return { status: 200, body: { days: service.daily(wholeNumber(req.query.get("days"), 14, 1, 120), wholeNumber(req.query.get("offset"), 0, -840, 840)) } };
    }
    // The standing order: read it, save the one being looked at, approve exactly the pin that was shown (the card is the person's consent), take the approval back.
    if (req.method === "GET" && sub === "/order") return { status: 200, body: { order: service.orderView() } };
    if (req.method === "PUT" && sub === "/order") return { status: 200, body: { order: service.saveOrder(await req.body()) } };
    if (req.method === "POST" && sub === "/order/approve") return { status: 200, body: { order: service.approveOrder((await req.body())["pin"]) } };
    if (req.method === "DELETE" && sub === "/order/approval") return { status: 200, body: { order: service.revokeOrder() } };
    if (req.method === "GET" && sub === "/audit") return { status: 200, body: { entries: service.recentAudit(wholeNumber(req.query.get("limit"), 50, 1, 200)) } };
    if (req.method === "GET" && sub === "/audit/verify") return { status: 200, body: { check: service.verifyAudit() } };
    return { status: 404, body: { error: "Nothing is here.", kind: "not_found" } };
  } catch (error) {
    return failure(error);
  }
}
