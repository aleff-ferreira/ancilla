import { CALL_MS, ConnectorError, explainError, type LiveConnection } from "./connection.js";
import type { RestDriverId, ServerTool } from "./manifest.js";
import { openSshDriver, SshHostStore } from "./ssh.js";

/**
 * Official REST API drivers wrapped as `LiveConnection`s so that Gmail, Google Drive, and Hostinger pass through the
 * exact same curated tool allowlist, schema sanitizer, secret redactor, taint tracker (`ReadLog`), SHA-256 argument-bound
 * `WriteGate` approval cards, and `activity.jsonl` audit log as MCP connectors.
 */

interface DriverTool {
  name: string;
  inputSchema: Record<string, unknown>;
  run(ctx: RestContext, args: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string; isError: boolean }>;
}

interface RestContext {
  baseUrl: string;
  token: string;
  fetchImpl: typeof fetch;
}

function str(value: unknown, max = 500): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function cleanHeader(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function combinedSignal(signal: AbortSignal, timeoutMs = CALL_MS): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
}

async function requestJson(
  ctx: RestContext,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<{ ok: boolean; status: number; data: unknown; text: string }> {
  let res: Response;
  try {
    res = await ctx.fetchImpl(url, {
      ...init,
      headers: {
        authorization: `Bearer ${ctx.token}`,
        accept: "application/json",
        ...(init.headers ?? {}),
      },
      signal: combinedSignal(signal),
    });
  } catch (error) {
    throw new ConnectorError(explainError(error, ctx.token));
  }
  const text = await res.text();
  if (res.status === 401 || res.status === 403) {
    throw new ConnectorError(explainError(new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`), ctx.token));
  }
  let data: unknown = null;
  if (text.trim() !== "") {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  return { ok: res.ok, status: res.status, data, text };
}

async function requestText(
  ctx: RestContext,
  url: string,
  signal: AbortSignal,
): Promise<{ ok: boolean; status: number; contentType: string; text: string }> {
  let res: Response;
  try {
    res = await ctx.fetchImpl(url, {
      method: "GET",
      headers: { authorization: `Bearer ${ctx.token}` },
      signal: combinedSignal(signal),
    });
  } catch (error) {
    throw new ConnectorError(explainError(error, ctx.token));
  }
  const text = await res.text();
  if (res.status === 401 || res.status === 403) {
    throw new ConnectorError(explainError(new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`), ctx.token));
  }
  return { ok: res.ok, status: res.status, contentType: res.headers.get("content-type") ?? "", text };
}

function apiFailure(status: number, data: unknown, fallbackText: string): { text: string; isError: true } {
  if (typeof data === "object" && data !== null) {
    const obj = data as Record<string, unknown>;
    const err = obj["error"];
    if (typeof err === "object" && err !== null && typeof (err as Record<string, unknown>)["message"] === "string") {
      return { text: `HTTP ${status}: ${String((err as Record<string, unknown>)["message"])}`, isError: true };
    }
    if (typeof obj["message"] === "string") {
      return { text: `HTTP ${status}: ${obj["message"]}`, isError: true };
    }
  }
  return { text: `HTTP ${status}: ${fallbackText.slice(0, 300) || "request failed"}`, isError: true };
}

// ---------------------------------------------------------------------------------------------------------------- Gmail REST driver

interface GmailPart {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailPart[];
  headers?: Array<{ name?: string; value?: string }>;
}

function decodeBase64Url(encoded: string): string {
  try {
    return Buffer.from(encoded, "base64url").toString("utf8");
  } catch {
    return "";
  }
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractGmailBody(payload: GmailPart | undefined): string {
  if (!payload) return "";
  if (payload.mimeType === "text/plain" && payload.body?.data) {
    return decodeBase64Url(payload.body.data).trim();
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      if (part.mimeType === "text/plain" && part.body?.data) {
        const plain = decodeBase64Url(part.body.data).trim();
        if (plain !== "") return plain;
      }
    }
    for (const part of payload.parts) {
      const nested = extractGmailBody(part);
      if (nested !== "") return nested;
    }
  }
  if (payload.mimeType === "text/html" && payload.body?.data) {
    return stripHtmlTags(decodeBase64Url(payload.body.data));
  }
  if (payload.body?.data) {
    return decodeBase64Url(payload.body.data).trim();
  }
  return "";
}

function headerMap(headers: Array<{ name?: string; value?: string }> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of headers ?? []) {
    if (typeof h.name === "string" && typeof h.value === "string") {
      out[h.name.toLowerCase()] = h.value;
    }
  }
  return out;
}

function formatGmailMessage(raw: Record<string, unknown>): Record<string, unknown> {
  const payload = raw["payload"] as GmailPart | undefined;
  const headers = headerMap(payload?.headers);
  const body = extractGmailBody(payload) || (typeof raw["snippet"] === "string" ? raw["snippet"] : "");
  return {
    id: raw["id"] ?? null,
    threadId: raw["threadId"] ?? null,
    from: headers["from"] ?? "",
    to: headers["to"] ?? "",
    cc: headers["cc"] ?? "",
    subject: headers["subject"] ?? "",
    date: headers["date"] ?? "",
    messageIdHeader: headers["message-id"] ?? "",
    body,
  };
}

function buildRfc2822Base64Url(fields: {
  to: string;
  subject: string;
  body: string;
  cc?: string;
  inReplyTo?: string;
}): string {
  const lines = [
    `To: ${cleanHeader(fields.to)}`,
    ...(fields.cc ? [`Cc: ${cleanHeader(fields.cc)}`] : []),
    `Subject: ${cleanHeader(fields.subject)}`,
    ...(fields.inReplyTo ? [`In-Reply-To: ${cleanHeader(fields.inReplyTo)}`, `References: ${cleanHeader(fields.inReplyTo)}`] : []),
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "",
    fields.body,
  ];
  return Buffer.from(lines.join("\r\n"), "utf8").toString("base64url");
}

const GMAIL_TOOLS: readonly DriverTool[] = [
  {
    name: "get_profile",
    inputSchema: { type: "object", properties: {} },
    async run(ctx, _args, signal) {
      const res = await requestJson(ctx, `${ctx.baseUrl}/users/me/profile`, { method: "GET" }, signal);
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "list_messages",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        max_results: { type: "integer", minimum: 1, maximum: 20, default: 10 },
      },
    },
    async run(ctx, args, signal) {
      const url = new URL(`${ctx.baseUrl}/users/me/messages`);
      const q = str(args["query"], 300);
      if (q !== "") url.searchParams.set("q", q);
      const max = Math.min(15, Math.max(1, Number(args["max_results"]) || 10));
      url.searchParams.set("maxResults", String(max));
      const res = await requestJson(ctx, url.toString(), { method: "GET" }, signal);
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      const list = Array.isArray((res.data as Record<string, unknown> | null)?.["messages"])
        ? ((res.data as Record<string, unknown>)["messages"] as Array<{ id?: string; threadId?: string }>)
        : [];
      const summaries: Array<Record<string, unknown>> = [];
      for (const item of list.slice(0, max)) {
        const id = str(item.id, 120);
        if (!id) continue;
        const metaUrl = new URL(`${ctx.baseUrl}/users/me/messages/${encodeURIComponent(id)}`);
        metaUrl.searchParams.set("format", "metadata");
        for (const h of ["From", "To", "Subject", "Date"]) metaUrl.searchParams.append("metadataHeaders", h);
        const detail = await requestJson(ctx, metaUrl.toString(), { method: "GET" }, signal);
        if (detail.ok && typeof detail.data === "object" && detail.data !== null) {
          const obj = detail.data as Record<string, unknown>;
          const headers = headerMap((obj["payload"] as GmailPart | undefined)?.headers);
          summaries.push({
            id,
            threadId: obj["threadId"] ?? item.threadId ?? null,
            from: headers["from"] ?? "",
            to: headers["to"] ?? "",
            subject: headers["subject"] ?? "",
            date: headers["date"] ?? "",
            snippet: obj["snippet"] ?? "",
          });
        } else {
          summaries.push({ id, threadId: item.threadId ?? null });
        }
      }
      return { text: JSON.stringify({ count: summaries.length, messages: summaries }), isError: false };
    },
  },
  {
    name: "get_message",
    inputSchema: {
      type: "object",
      properties: { message_id: { type: "string" } },
      required: ["message_id"],
    },
    async run(ctx, args, signal) {
      const id = str(args["message_id"], 120);
      if (!id) return { text: "message_id is required.", isError: true };
      const res = await requestJson(ctx, `${ctx.baseUrl}/users/me/messages/${encodeURIComponent(id)}?format=full`, { method: "GET" }, signal);
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(formatGmailMessage((res.data ?? {}) as Record<string, unknown>)), isError: false };
    },
  },
  {
    name: "get_thread",
    inputSchema: {
      type: "object",
      properties: { thread_id: { type: "string" } },
      required: ["thread_id"],
    },
    async run(ctx, args, signal) {
      const id = str(args["thread_id"], 120);
      if (!id) return { text: "thread_id is required.", isError: true };
      const res = await requestJson(ctx, `${ctx.baseUrl}/users/me/threads/${encodeURIComponent(id)}?format=full`, { method: "GET" }, signal);
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      const data = (res.data ?? {}) as Record<string, unknown>;
      const rawMessages = Array.isArray(data["messages"]) ? (data["messages"] as Array<Record<string, unknown>>) : [];
      return {
        text: JSON.stringify({ id: data["id"] ?? id, messages: rawMessages.map(formatGmailMessage) }),
        isError: false,
      };
    },
  },
  {
    name: "list_labels",
    inputSchema: { type: "object", properties: {} },
    async run(ctx, _args, signal) {
      const res = await requestJson(ctx, `${ctx.baseUrl}/users/me/labels`, { method: "GET" }, signal);
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "create_draft",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string" },
        subject: { type: "string" },
        body: { type: "string" },
        cc: { type: "string" },
        thread_id: { type: "string" },
      },
      required: ["to", "subject", "body"],
    },
    async run(ctx, args, signal) {
      const to = str(args["to"], 320);
      const subject = str(args["subject"], 300);
      const body = typeof args["body"] === "string" ? args["body"] : "";
      const cc = str(args["cc"], 320);
      const threadId = str(args["thread_id"], 120);
      if (!to || !subject) return { text: "to and subject are required.", isError: true };
      const raw = buildRfc2822Base64Url({ to, subject, body, ...(cc ? { cc } : {}) });
      const res = await requestJson(
        ctx,
        `${ctx.baseUrl}/users/me/drafts`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message: { raw, ...(threadId ? { threadId } : {}) } }),
        },
        signal,
      );
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "send_message",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string" },
        subject: { type: "string" },
        body: { type: "string" },
        cc: { type: "string" },
      },
      required: ["to", "subject", "body"],
    },
    async run(ctx, args, signal) {
      const to = str(args["to"], 320);
      const subject = str(args["subject"], 300);
      const body = typeof args["body"] === "string" ? args["body"] : "";
      const cc = str(args["cc"], 320);
      if (!to || !subject) return { text: "to and subject are required.", isError: true };
      const raw = buildRfc2822Base64Url({ to, subject, body, ...(cc ? { cc } : {}) });
      const res = await requestJson(
        ctx,
        `${ctx.baseUrl}/users/me/messages/send`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ raw }),
        },
        signal,
      );
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "send_reply",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string" },
        to: { type: "string" },
        subject: { type: "string" },
        body: { type: "string" },
        in_reply_to: { type: "string" },
      },
      required: ["thread_id", "to", "subject", "body"],
    },
    async run(ctx, args, signal) {
      const threadId = str(args["thread_id"], 120);
      const to = str(args["to"], 320);
      const rawSubject = str(args["subject"], 300);
      const body = typeof args["body"] === "string" ? args["body"] : "";
      const inReplyTo = str(args["in_reply_to"], 240);
      if (!threadId || !to || !rawSubject) return { text: "thread_id, to and subject are required.", isError: true };
      const subject = /^re:/i.test(rawSubject) ? rawSubject : `Re: ${rawSubject}`;
      const raw = buildRfc2822Base64Url({ to, subject, body, ...(inReplyTo ? { inReplyTo } : {}) });
      const res = await requestJson(
        ctx,
        `${ctx.baseUrl}/users/me/messages/send`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ raw, threadId }),
        },
        signal,
      );
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
];

// --------------------------------------------------------------------------------------------------------- Google Drive REST driver

function driveUploadBase(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/drive/v3")) {
    return `${trimmed.slice(0, -"/drive/v3".length)}/upload/drive/v3`;
  }
  return `${trimmed}/upload`;
}

function buildDriveQuery(raw: string): string {
  const q = raw.trim();
  if (q === "") return "trashed = false";
  if (/\b(?:contains|=|in\s+parents|mimeType|trashed)\b/.test(q)) return q;
  const escaped = q.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  return `name contains '${escaped}' and trashed = false`;
}

function buildMultipartRelated(metadata: Record<string, unknown>, content: string, mimeType: string): { contentType: string; body: string } {
  const boundary = `ancilla_drive_${Date.now().toString(36)}`;
  const body = [
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    JSON.stringify(metadata),
    `--${boundary}`,
    `Content-Type: ${cleanHeader(mimeType) || "text/plain; charset=UTF-8"}`,
    "",
    content,
    `--${boundary}--`,
  ].join("\r\n");
  return { contentType: `multipart/related; boundary=${boundary}`, body };
}

const GOOGLE_DRIVE_TOOLS: readonly DriverTool[] = [
  {
    name: "about_drive",
    inputSchema: { type: "object", properties: {} },
    async run(ctx, _args, signal) {
      const res = await requestJson(
        ctx,
        `${ctx.baseUrl}/about?fields=user(displayName,emailAddress),storageQuota(limit,usage,usageInDrive)`,
        { method: "GET" },
        signal,
      );
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "search_files",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        page_size: { type: "integer", minimum: 1, maximum: 30, default: 15 },
      },
    },
    async run(ctx, args, signal) {
      const url = new URL(`${ctx.baseUrl}/files`);
      url.searchParams.set("q", buildDriveQuery(str(args["query"], 300)));
      const size = Math.min(30, Math.max(1, Number(args["page_size"]) || 15));
      url.searchParams.set("pageSize", String(size));
      url.searchParams.set("fields", "files(id,name,mimeType,modifiedTime,size,webViewLink)");
      const res = await requestJson(ctx, url.toString(), { method: "GET" }, signal);
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "get_file_metadata",
    inputSchema: {
      type: "object",
      properties: { file_id: { type: "string" } },
      required: ["file_id"],
    },
    async run(ctx, args, signal) {
      const id = str(args["file_id"], 160);
      if (!id) return { text: "file_id is required.", isError: true };
      const url = `${ctx.baseUrl}/files/${encodeURIComponent(id)}?fields=id,name,mimeType,modifiedTime,size,description,owners(displayName,emailAddress),webViewLink`;
      const res = await requestJson(ctx, url, { method: "GET" }, signal);
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "read_file_text",
    inputSchema: {
      type: "object",
      properties: { file_id: { type: "string" } },
      required: ["file_id"],
    },
    async run(ctx, args, signal) {
      const id = str(args["file_id"], 160);
      if (!id) return { text: "file_id is required.", isError: true };
      const meta = await requestJson(ctx, `${ctx.baseUrl}/files/${encodeURIComponent(id)}?fields=id,name,mimeType,size`, { method: "GET" }, signal);
      if (!meta.ok) return apiFailure(meta.status, meta.data, meta.text);
      const info = (meta.data ?? {}) as Record<string, unknown>;
      const mime = str(info["mimeType"], 120);
      const name = str(info["name"], 200);
      let contentUrl: string | null = null;
      if (mime === "application/vnd.google-apps.document" || mime === "application/vnd.google-apps.presentation") {
        contentUrl = `${ctx.baseUrl}/files/${encodeURIComponent(id)}/export?mimeType=text%2Fplain`;
      } else if (mime === "application/vnd.google-apps.spreadsheet") {
        contentUrl = `${ctx.baseUrl}/files/${encodeURIComponent(id)}/export?mimeType=text%2Fcsv`;
      } else if (
        mime.startsWith("text/") ||
        mime === "application/json" ||
        mime === "application/xml" ||
        mime === "application/javascript" ||
        /\.(?:txt|md|csv|json|yaml|yml|xml|html|log)$/i.test(name)
      ) {
        contentUrl = `${ctx.baseUrl}/files/${encodeURIComponent(id)}?alt=media`;
      }
      if (!contentUrl) {
        return { text: `File "${name || id}" has binary type ${mime || "unknown"} and cannot be read as plain text.`, isError: true };
      }
      const downloaded = await requestText(ctx, contentUrl, signal);
      if (!downloaded.ok) return { text: `HTTP ${downloaded.status}: ${downloaded.text.slice(0, 240)}`, isError: true };
      return { text: downloaded.text, isError: false };
    },
  },
  {
    name: "create_folder",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        parent_id: { type: "string" },
      },
      required: ["name"],
    },
    async run(ctx, args, signal) {
      const name = str(args["name"], 240);
      const parentId = str(args["parent_id"], 160);
      if (!name) return { text: "name is required.", isError: true };
      const res = await requestJson(
        ctx,
        `${ctx.baseUrl}/files?fields=id,name,mimeType,webViewLink`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name,
            mimeType: "application/vnd.google-apps.folder",
            ...(parentId ? { parents: [parentId] } : {}),
          }),
        },
        signal,
      );
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "create_file",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        content: { type: "string" },
        mime_type: { type: "string" },
        parent_id: { type: "string" },
      },
      required: ["name", "content"],
    },
    async run(ctx, args, signal) {
      const name = str(args["name"], 240);
      const content = typeof args["content"] === "string" ? args["content"] : "";
      const mimeType = str(args["mime_type"], 120) || "text/plain";
      const parentId = str(args["parent_id"], 160);
      if (!name) return { text: "name is required.", isError: true };
      const mp = buildMultipartRelated({ name, mimeType, ...(parentId ? { parents: [parentId] } : {}) }, content, mimeType);
      const res = await requestJson(
        ctx,
        `${driveUploadBase(ctx.baseUrl)}/files?uploadType=multipart&fields=id,name,mimeType,webViewLink`,
        {
          method: "POST",
          headers: { "content-type": mp.contentType },
          body: mp.body,
        },
        signal,
      );
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "update_file",
    inputSchema: {
      type: "object",
      properties: {
        file_id: { type: "string" },
        content: { type: "string" },
        name: { type: "string" },
        mime_type: { type: "string" },
      },
      required: ["file_id", "content"],
    },
    async run(ctx, args, signal) {
      const id = str(args["file_id"], 160);
      const content = typeof args["content"] === "string" ? args["content"] : "";
      const name = str(args["name"], 240);
      const mimeType = str(args["mime_type"], 120) || "text/plain";
      if (!id) return { text: "file_id is required.", isError: true };
      const mp = buildMultipartRelated({ ...(name ? { name } : {}) }, content, mimeType);
      const res = await requestJson(
        ctx,
        `${driveUploadBase(ctx.baseUrl)}/files/${encodeURIComponent(id)}?uploadType=multipart&fields=id,name,mimeType,modifiedTime,webViewLink`,
        {
          method: "PATCH",
          headers: { "content-type": mp.contentType },
          body: mp.body,
        },
        signal,
      );
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
];

// ------------------------------------------------------------------------------------------------------------ Hostinger REST driver

const HOSTINGER_TOOLS: readonly DriverTool[] = [
  {
    name: "list_domains",
    inputSchema: { type: "object", properties: {} },
    async run(ctx, _args, signal) {
      const res = await requestJson(ctx, `${ctx.baseUrl}/api/domains/v1/portfolio`, { method: "GET" }, signal);
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "get_dns_records",
    inputSchema: {
      type: "object",
      properties: { domain: { type: "string" } },
      required: ["domain"],
    },
    async run(ctx, args, signal) {
      const domain = str(args["domain"], 253);
      if (!domain) return { text: "domain is required.", isError: true };
      const res = await requestJson(ctx, `${ctx.baseUrl}/api/dns/v1/zones/${encodeURIComponent(domain)}`, { method: "GET" }, signal);
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "list_vps",
    inputSchema: { type: "object", properties: {} },
    async run(ctx, _args, signal) {
      const res = await requestJson(ctx, `${ctx.baseUrl}/api/vps/v1/virtual-machines`, { method: "GET" }, signal);
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "get_vps",
    inputSchema: {
      type: "object",
      properties: { virtual_machine_id: { type: "integer" } },
      required: ["virtual_machine_id"],
    },
    async run(ctx, args, signal) {
      const id = Number(args["virtual_machine_id"]);
      if (!Number.isInteger(id) || id <= 0) return { text: "virtual_machine_id must be a positive integer.", isError: true };
      const res = await requestJson(ctx, `${ctx.baseUrl}/api/vps/v1/virtual-machines/${id}`, { method: "GET" }, signal);
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "list_subscriptions",
    inputSchema: { type: "object", properties: {} },
    async run(ctx, _args, signal) {
      const res = await requestJson(ctx, `${ctx.baseUrl}/api/billing/v1/subscriptions`, { method: "GET" }, signal);
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "create_vps_snapshot",
    inputSchema: {
      type: "object",
      properties: { virtual_machine_id: { type: "integer" } },
      required: ["virtual_machine_id"],
    },
    async run(ctx, args, signal) {
      const id = Number(args["virtual_machine_id"]);
      if (!Number.isInteger(id) || id <= 0) return { text: "virtual_machine_id must be a positive integer.", isError: true };
      const res = await requestJson(ctx, `${ctx.baseUrl}/api/vps/v1/virtual-machines/${id}/snapshot`, { method: "POST" }, signal);
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data ?? { ok: true }), isError: false };
    },
  },
  {
    name: "update_dns_records",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string" },
        overwrite: { type: "boolean", default: false },
        zone: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              type: { type: "string", enum: ["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SRV", "CAA"] },
              ttl: { type: "integer" },
              records: {
                type: "array",
                items: {
                  type: "object",
                  properties: { content: { type: "string" } },
                  required: ["content"],
                },
              },
            },
            required: ["name", "type", "records"],
          },
        },
      },
      required: ["domain", "zone"],
    },
    async run(ctx, args, signal) {
      const domain = str(args["domain"], 253);
      const zone = Array.isArray(args["zone"]) ? args["zone"] : null;
      if (!domain || !zone) return { text: "domain and zone array are required.", isError: true };
      const res = await requestJson(
        ctx,
        `${ctx.baseUrl}/api/dns/v1/zones/${encodeURIComponent(domain)}`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ overwrite: args["overwrite"] === true, zone }),
        },
        signal,
      );
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data ?? { ok: true }), isError: false };
    },
  },
  {
    name: "reset_vps",
    inputSchema: {
      type: "object",
      properties: { virtual_machine_id: { type: "integer" } },
      required: ["virtual_machine_id"],
    },
    async run(ctx, args, signal) {
      const id = Number(args["virtual_machine_id"]);
      if (!Number.isInteger(id) || id <= 0) return { text: "virtual_machine_id must be a positive integer.", isError: true };
      const res = await requestJson(ctx, `${ctx.baseUrl}/api/vps/v1/virtual-machines/${id}/restart`, { method: "POST" }, signal);
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data ?? { ok: true }), isError: false };
    },
  },
];

// --------------------------------------------------------------------------------------------------------- Google Colab REST driver

interface IpynbCell {
  cell_type?: string;
  source?: string | string[];
  execution_count?: number | null;
  metadata?: Record<string, unknown>;
  outputs?: Array<Record<string, unknown>>;
}

function cellText(source: unknown): string {
  if (typeof source === "string") return source;
  if (Array.isArray(source)) return source.map((line) => (typeof line === "string" ? line : "")).join("");
  return "";
}

function toNotebookLines(text: string): string[] {
  if (!text) return [];
  const parts = text.split("\n");
  return parts.map((line, idx) => (idx < parts.length - 1 ? `${line}\n` : line));
}

function summarizeNotebookOutputs(outputs: unknown): string[] {
  if (!Array.isArray(outputs)) return [];
  const lines: string[] = [];
  for (const out of outputs.slice(0, 8)) {
    if (!out || typeof out !== "object") continue;
    const rec = out as Record<string, unknown>;
    const outType = str(rec["output_type"], 40);
    if (outType === "stream") {
      const txt = cellText(rec["text"]).trim();
      if (txt) lines.push(txt.slice(0, 600));
    } else if (outType === "error") {
      const ename = str(rec["ename"], 80);
      const evalue = str(rec["evalue"], 240);
      lines.push(`Error: ${ename}${evalue ? `: ${evalue}` : ""}`);
    } else if (rec["data"] && typeof rec["data"] === "object") {
      const data = rec["data"] as Record<string, unknown>;
      const plain = cellText(data["text/plain"]).trim();
      if (plain) lines.push(plain.slice(0, 600));
      else if (data["image/png"]) lines.push("[image/png output omitted]");
      else if (data["text/html"]) lines.push("[text/html output omitted]");
    }
  }
  return lines;
}

function validateColabRuntimeUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new ConnectorError("runtime_url must be a valid http://127.0.0.1:<port> or https:// Colab/Jupyter URL.");
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  const isAllowedHttps =
    parsed.protocol === "https:" &&
    (host === "colab.research.google.com" || host.endsWith(".googleusercontent.com") || host.endsWith(".colab.dev"));
  if ((parsed.protocol === "http:" && isLoopback) || isAllowedHttps) {
    return parsed;
  }
  throw new ConnectorError(
    "For SSRF safety, runtime_url must be a loopback forwarded runtime (http://127.0.0.1:<port> or http://localhost:<port>) or an official Colab runtime (*.googleusercontent.com).",
  );
}

async function fetchRuntimeJson(
  fetchImpl: typeof fetch,
  baseUrl: URL,
  subPath: string,
  runtimeToken: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<{ ok: boolean; status: number; data: unknown; text: string }> {
  const target = new URL(subPath.replace(/^\/+/, ""), baseUrl.toString().replace(/\/?$/, "/"));
  let res: Response;
  try {
    res = await fetchImpl(target.toString(), {
      ...init,
      headers: {
        accept: "application/json",
        ...(runtimeToken ? { authorization: `token ${runtimeToken}` } : {}),
        ...(init.headers ?? {}),
      },
      signal: combinedSignal(signal),
    });
  } catch (err) {
    throw new ConnectorError(explainError(err, runtimeToken || "colab-runtime"));
  }
  const text = await res.text();
  let data: unknown = null;
  if (text.trim()) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  return { ok: res.ok, status: res.status, data, text };
}

const GOOGLE_COLAB_TOOLS: readonly DriverTool[] = [
  {
    name: "about_colab",
    inputSchema: { type: "object", properties: {} },
    async run(ctx, _args, signal) {
      const res = await requestJson(
        ctx,
        `${ctx.baseUrl}/about?fields=user(displayName,emailAddress),storageQuota(limit,usage,usageInDrive)`,
        { method: "GET" },
        signal,
      );
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify({ colabReady: true, account: res.data }), isError: false };
    },
  },
  {
    name: "list_notebooks",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        page_size: { type: "integer", minimum: 1, maximum: 30, default: 15 },
      },
    },
    async run(ctx, args, signal) {
      const url = new URL(`${ctx.baseUrl}/files`);
      const q = str(args["query"], 240);
      const escaped = q.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
      const baseFilter = "(mimeType = 'application/vnd.google.colaboratory' or name contains '.ipynb') and trashed = false";
      url.searchParams.set("q", q ? `${baseFilter} and name contains '${escaped}'` : baseFilter);
      const size = Math.min(30, Math.max(1, Number(args["page_size"]) || 15));
      url.searchParams.set("pageSize", String(size));
      url.searchParams.set("orderBy", "modifiedTime desc");
      url.searchParams.set("fields", "files(id,name,mimeType,modifiedTime,size,webViewLink)");
      const res = await requestJson(ctx, url.toString(), { method: "GET" }, signal);
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      const files = Array.isArray((res.data as Record<string, unknown> | null)?.["files"])
        ? ((res.data as Record<string, unknown>)["files"] as Array<Record<string, unknown>>)
        : [];
      const notebooks = files.map((f) => {
        const id = str(f["id"], 160);
        return {
          ...f,
          colabUrl: id ? `https://colab.research.google.com/drive/${encodeURIComponent(id)}` : null,
        };
      });
      return { text: JSON.stringify({ count: notebooks.length, notebooks }), isError: false };
    },
  },
  {
    name: "get_notebook",
    inputSchema: {
      type: "object",
      properties: { notebook_id: { type: "string" } },
      required: ["notebook_id"],
    },
    async run(ctx, args, signal) {
      const id = str(args["notebook_id"], 160);
      if (!id) return { text: "notebook_id is required.", isError: true };
      const meta = await requestJson(
        ctx,
        `${ctx.baseUrl}/files/${encodeURIComponent(id)}?fields=id,name,mimeType,modifiedTime,size`,
        { method: "GET" },
        signal,
      );
      if (!meta.ok) return apiFailure(meta.status, meta.data, meta.text);
      const dl = await requestText(ctx, `${ctx.baseUrl}/files/${encodeURIComponent(id)}?alt=media`, signal);
      if (!dl.ok) return { text: `HTTP ${dl.status}: ${dl.text.slice(0, 240)}`, isError: true };
      let nb: Record<string, unknown>;
      try {
        nb = JSON.parse(dl.text) as Record<string, unknown>;
      } catch {
        return { text: "File is not valid .ipynb JSON.", isError: true };
      }
      const nbMeta = (nb["metadata"] && typeof nb["metadata"] === "object" ? nb["metadata"] : {}) as Record<string, unknown>;
      const rawCells = Array.isArray(nb["cells"]) ? (nb["cells"] as IpynbCell[]) : [];
      const outline = rawCells.slice(0, 60).map((cell, index) => {
        const src = cellText(cell.source);
        const firstLine = src.split(/\r?\n/).find((l) => l.trim() !== "")?.trim().slice(0, 100) ?? "";
        return {
          index,
          cell_type: cell.cell_type ?? "code",
          lines: src ? src.split(/\r?\n/).length : 0,
          preview: firstLine,
          has_outputs: Array.isArray(cell.outputs) && cell.outputs.length > 0,
        };
      });
      return {
        text: JSON.stringify({
          file: meta.data,
          colabUrl: `https://colab.research.google.com/drive/${encodeURIComponent(id)}`,
          nbformat: nb["nbformat"] ?? 4,
          kernelspec: nbMeta["kernelspec"] ?? null,
          accelerator: nbMeta["accelerator"] ?? (nbMeta["colab"] as Record<string, unknown> | undefined)?.["machine_shape"] ?? "CPU",
          totalCells: rawCells.length,
          outline,
        }),
        isError: false,
      };
    },
  },
  {
    name: "read_notebook_cells",
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: { type: "string" },
        start_cell: { type: "integer", minimum: 0, default: 0 },
        end_cell: { type: "integer", minimum: 0, default: 20 },
      },
      required: ["notebook_id"],
    },
    async run(ctx, args, signal) {
      const id = str(args["notebook_id"], 160);
      if (!id) return { text: "notebook_id is required.", isError: true };
      const dl = await requestText(ctx, `${ctx.baseUrl}/files/${encodeURIComponent(id)}?alt=media`, signal);
      if (!dl.ok) return { text: `HTTP ${dl.status}: ${dl.text.slice(0, 240)}`, isError: true };
      let nb: Record<string, unknown>;
      try {
        nb = JSON.parse(dl.text) as Record<string, unknown>;
      } catch {
        return { text: "File is not valid .ipynb JSON.", isError: true };
      }
      const rawCells = Array.isArray(nb["cells"]) ? (nb["cells"] as IpynbCell[]) : [];
      const start = Math.max(0, Number(args["start_cell"] ?? 0) || 0);
      const end = Math.min(rawCells.length, Math.max(start + 1, Number(args["end_cell"] ?? start + 20) || start + 20));
      const cells = rawCells.slice(start, end).map((cell, offset) => ({
        index: start + offset,
        cell_type: cell.cell_type ?? "code",
        execution_count: cell.execution_count ?? null,
        source: cellText(cell.source),
        outputs: summarizeNotebookOutputs(cell.outputs),
      }));
      return { text: JSON.stringify({ notebook_id: id, totalCells: rawCells.length, start, end, cells }), isError: false };
    },
  },
  {
    name: "colab_links",
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: { type: "string" },
        github_repo: { type: "string" },
        github_branch: { type: "string", default: "main" },
        github_path: { type: "string" },
      },
    },
    async run(_ctx, args) {
      const id = str(args["notebook_id"], 160);
      const repo = str(args["github_repo"], 160).replace(/^\/+|\/+$/g, "");
      const branch = str(args["github_branch"], 100) || "main";
      const path = str(args["github_path"], 300).replace(/^\/+/, "");
      const links: Record<string, string> = {};
      if (id) {
        links["driveColabUrl"] = `https://colab.research.google.com/drive/${encodeURIComponent(id)}`;
      }
      if (repo && path) {
        links["githubColabUrl"] = `https://colab.research.google.com/github/${repo}/blob/${encodeURIComponent(branch)}/${path}`;
      }
      if (Object.keys(links).length === 0) {
        return { text: "Provide notebook_id (for a Drive Colab notebook) or github_repo + github_path.", isError: true };
      }
      return { text: JSON.stringify(links), isError: false };
    },
  },
  {
    name: "runtime_status",
    inputSchema: {
      type: "object",
      properties: {
        runtime_url: { type: "string" },
        runtime_token: { type: "string" },
      },
      required: ["runtime_url"],
    },
    async run(ctx, args, signal) {
      const parsed = validateColabRuntimeUrl(str(args["runtime_url"], 400));
      const rtToken = str(args["runtime_token"], 400) || parsed.searchParams.get("token") || "";
      parsed.search = "";
      const [statusRes, kernelsRes, sessionsRes] = await Promise.all([
        fetchRuntimeJson(ctx.fetchImpl, parsed, "api/status", rtToken, { method: "GET" }, signal),
        fetchRuntimeJson(ctx.fetchImpl, parsed, "api/kernels", rtToken, { method: "GET" }, signal),
        fetchRuntimeJson(ctx.fetchImpl, parsed, "api/sessions", rtToken, { method: "GET" }, signal),
      ]);
      if (!kernelsRes.ok && !statusRes.ok) {
        return apiFailure(kernelsRes.status || statusRes.status, kernelsRes.data, kernelsRes.text);
      }
      return {
        text: JSON.stringify({
          runtime: parsed.origin,
          status: statusRes.data,
          kernels: kernelsRes.data,
          sessions: sessionsRes.data,
        }),
        isError: false,
      };
    },
  },
  {
    name: "create_notebook",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        accelerator: { type: "string", enum: ["NONE", "GPU", "TPU"], default: "NONE" },
        parent_id: { type: "string" },
        cells: {
          type: "array",
          items: {
            type: "object",
            properties: {
              cell_type: { type: "string", enum: ["code", "markdown"] },
              source: { type: "string" },
            },
            required: ["cell_type", "source"],
          },
        },
      },
      required: ["name"],
    },
    async run(ctx, args, signal) {
      const rawName = str(args["name"], 220);
      if (!rawName) return { text: "name is required.", isError: true };
      const name = rawName.endsWith(".ipynb") ? rawName : `${rawName}.ipynb`;
      const accel = str(args["accelerator"], 16).toUpperCase();
      const parentId = str(args["parent_id"], 160);
      const rawCells = Array.isArray(args["cells"]) ? (args["cells"] as Array<Record<string, unknown>>) : [];
      const cells = (rawCells.length > 0 ? rawCells : [{ cell_type: "markdown", source: `# ${rawName.replace(/\.ipynb$/i, "")}` }]).map((c) => {
        const kind = str(c["cell_type"], 20) === "markdown" ? "markdown" : "code";
        const src = typeof c["source"] === "string" ? c["source"] : "";
        return kind === "markdown"
          ? { cell_type: "markdown", metadata: {}, source: toNotebookLines(src) }
          : { cell_type: "code", metadata: {}, execution_count: null, outputs: [], source: toNotebookLines(src) };
      });
      const ipynb = {
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
          colab: { name, provenance: [] },
          kernelspec: { name: "python3", display_name: "Python 3" },
          language_info: { name: "python" },
          ...(accel === "GPU" || accel === "TPU" ? { accelerator: accel } : {}),
        },
        cells,
      };
      const mp = buildMultipartRelated(
        {
          name,
          mimeType: "application/vnd.google.colaboratory",
          ...(parentId ? { parents: [parentId] } : {}),
        },
        JSON.stringify(ipynb, null, 2),
        "application/x-ipynb+json",
      );
      const res = await requestJson(
        ctx,
        `${driveUploadBase(ctx.baseUrl)}/files?uploadType=multipart&fields=id,name,mimeType,webViewLink`,
        { method: "POST", headers: { "content-type": mp.contentType }, body: mp.body },
        signal,
      );
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      const created = (res.data ?? {}) as Record<string, unknown>;
      const id = str(created["id"], 160);
      return {
        text: JSON.stringify({
          ...created,
          colabUrl: id ? `https://colab.research.google.com/drive/${encodeURIComponent(id)}` : null,
        }),
        isError: false,
      };
    },
  },
  {
    name: "update_notebook",
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: { type: "string" },
        mode: { type: "string", enum: ["append", "replace_cell", "replace_all"], default: "append" },
        cell_index: { type: "integer", minimum: 0 },
        cells: {
          type: "array",
          items: {
            type: "object",
            properties: {
              cell_type: { type: "string", enum: ["code", "markdown"] },
              source: { type: "string" },
            },
            required: ["cell_type", "source"],
          },
        },
      },
      required: ["notebook_id", "cells"],
    },
    async run(ctx, args, signal) {
      const id = str(args["notebook_id"], 160);
      const mode = str(args["mode"], 20) || "append";
      const incomingRaw = Array.isArray(args["cells"]) ? (args["cells"] as Array<Record<string, unknown>>) : [];
      if (!id || incomingRaw.length === 0) return { text: "notebook_id and non-empty cells array are required.", isError: true };

      const formattedIncoming: IpynbCell[] = incomingRaw.map((c) => {
        const kind = str(c["cell_type"], 20) === "markdown" ? "markdown" : "code";
        const src = typeof c["source"] === "string" ? c["source"] : "";
        return kind === "markdown"
          ? { cell_type: "markdown", metadata: {}, source: toNotebookLines(src) }
          : { cell_type: "code", metadata: {}, execution_count: null, outputs: [], source: toNotebookLines(src) };
      });

      let nb: Record<string, unknown> = {
        nbformat: 4,
        nbformat_minor: 5,
        metadata: { kernelspec: { name: "python3", display_name: "Python 3" } },
        cells: [],
      };
      if (mode !== "replace_all") {
        const dl = await requestText(ctx, `${ctx.baseUrl}/files/${encodeURIComponent(id)}?alt=media`, signal);
        if (!dl.ok) return { text: `HTTP ${dl.status}: ${dl.text.slice(0, 240)}`, isError: true };
        try {
          nb = JSON.parse(dl.text) as Record<string, unknown>;
        } catch {
          return { text: "Existing Drive file is not valid .ipynb JSON.", isError: true };
        }
      }
      const existingCells = Array.isArray(nb["cells"]) ? [...(nb["cells"] as IpynbCell[])] : [];
      if (mode === "replace_all") {
        nb["cells"] = formattedIncoming;
      } else if (mode === "replace_cell") {
        const idx = Number(args["cell_index"]);
        if (!Number.isInteger(idx) || idx < 0 || idx >= existingCells.length) {
          return { text: `cell_index must be between 0 and ${Math.max(0, existingCells.length - 1)}.`, isError: true };
        }
        existingCells.splice(idx, 1, ...formattedIncoming);
        nb["cells"] = existingCells;
      } else {
        nb["cells"] = [...existingCells, ...formattedIncoming];
      }

      const mp = buildMultipartRelated({}, JSON.stringify(nb, null, 2), "application/x-ipynb+json");
      const res = await requestJson(
        ctx,
        `${driveUploadBase(ctx.baseUrl)}/files/${encodeURIComponent(id)}?uploadType=multipart&fields=id,name,modifiedTime,webViewLink`,
        { method: "PATCH", headers: { "content-type": mp.contentType }, body: mp.body },
        signal,
      );
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return {
        text: JSON.stringify({
          ...(res.data as Record<string, unknown>),
          totalCells: (nb["cells"] as unknown[]).length,
          colabUrl: `https://colab.research.google.com/drive/${encodeURIComponent(id)}`,
        }),
        isError: false,
      };
    },
  },
  {
    name: "run_notebook_cell",
    inputSchema: {
      type: "object",
      properties: {
        runtime_url: { type: "string" },
        runtime_token: { type: "string" },
        kernel_id: { type: "string" },
        code: { type: "string" },
      },
      required: ["runtime_url", "code"],
    },
    async run(ctx, args, signal) {
      const parsed = validateColabRuntimeUrl(str(args["runtime_url"], 400));
      const rtToken = str(args["runtime_token"], 400) || parsed.searchParams.get("token") || "";
      const code = typeof args["code"] === "string" ? args["code"] : "";
      if (!code.trim()) return { text: "code is required.", isError: true };
      parsed.search = "";

      let kernelId = str(args["kernel_id"], 120);
      if (!kernelId) {
        const kernelsRes = await fetchRuntimeJson(ctx.fetchImpl, parsed, "api/kernels", rtToken, { method: "GET" }, signal);
        if (!kernelsRes.ok) return apiFailure(kernelsRes.status, kernelsRes.data, kernelsRes.text);
        const list = Array.isArray(kernelsRes.data) ? (kernelsRes.data as Array<Record<string, unknown>>) : [];
        if (list[0] && typeof list[0]["id"] === "string") {
          kernelId = list[0]["id"];
        } else {
          const started = await fetchRuntimeJson(
            ctx.fetchImpl,
            parsed,
            "api/kernels",
            rtToken,
            { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "python3" }) },
            signal,
          );
          if (!started.ok) return apiFailure(started.status, started.data, started.text);
          kernelId = str((started.data as Record<string, unknown> | null)?.["id"], 120);
        }
      }
      if (!kernelId) return { text: "Could not find or start a Python kernel on the attached runtime.", isError: true };

      const execRes = await fetchRuntimeJson(
        ctx.fetchImpl,
        parsed,
        `api/kernels/${encodeURIComponent(kernelId)}/execute`,
        rtToken,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) },
        signal,
      );
      if (!execRes.ok) {
        return apiFailure(execRes.status, execRes.data, execRes.text);
      }
      return { text: JSON.stringify({ kernel_id: kernelId, result: execRes.data ?? execRes.text }), isError: false };
    },
  },
];

// ------------------------------------------------------------------------------------------------------------- YouTube REST driver

const YOUTUBE_TOOLS: readonly DriverTool[] = [
  {
    name: "get_my_channel",
    inputSchema: { type: "object", properties: {} },
    async run(ctx, _args, signal) {
      const res = await requestJson(
        ctx,
        `${ctx.baseUrl}/channels?part=snippet,contentDetails,statistics&mine=true`,
        { method: "GET" },
        signal,
      );
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      const data = (res.data ?? {}) as Record<string, unknown>;
      const items = Array.isArray(data["items"]) ? data["items"] : [];
      if (items.length === 0) {
        return {
          text: JSON.stringify({
            connected: true,
            channel: null,
            note: "Authenticated with YouTube (this Google account does not have a public creator channel yet).",
          }),
          isError: false,
        };
      }
      return { text: JSON.stringify({ connected: true, channel: items[0] }), isError: false };
    },
  },
  {
    name: "search_videos",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        type: { type: "string", enum: ["video", "channel", "playlist"], default: "video" },
        max_results: { type: "integer", minimum: 1, maximum: 25, default: 10 },
      },
      required: ["query"],
    },
    async run(ctx, args, signal) {
      const q = str(args["query"], 300);
      if (!q) return { text: "query is required.", isError: true };
      const kind = str(args["type"], 20) || "video";
      const max = Math.min(25, Math.max(1, Number(args["max_results"]) || 10));
      const url = new URL(`${ctx.baseUrl}/search`);
      url.searchParams.set("part", "snippet");
      url.searchParams.set("q", q);
      url.searchParams.set("type", kind);
      url.searchParams.set("maxResults", String(max));
      const res = await requestJson(ctx, url.toString(), { method: "GET" }, signal);
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      const rawItems = Array.isArray((res.data as Record<string, unknown> | null)?.["items"])
        ? ((res.data as Record<string, unknown>)["items"] as Array<Record<string, unknown>>)
        : [];
      const results = rawItems.map((item) => {
        const idObj = (item["id"] ?? {}) as Record<string, unknown>;
        const snippet = (item["snippet"] ?? {}) as Record<string, unknown>;
        const videoId = str(idObj["videoId"], 60);
        const playlistId = str(idObj["playlistId"], 80);
        const channelId = str(idObj["channelId"] ?? snippet["channelId"], 80);
        return {
          videoId: videoId || null,
          playlistId: playlistId || null,
          channelId: channelId || null,
          title: snippet["title"] ?? "",
          channelTitle: snippet["channelTitle"] ?? "",
          publishedAt: snippet["publishedAt"] ?? "",
          description: snippet["description"] ?? "",
          url: videoId
            ? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`
            : playlistId
              ? `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`
              : channelId
                ? `https://www.youtube.com/channel/${encodeURIComponent(channelId)}`
                : null,
        };
      });
      return { text: JSON.stringify({ count: results.length, results }), isError: false };
    },
  },
  {
    name: "get_video",
    inputSchema: {
      type: "object",
      properties: { video_id: { type: "string" } },
      required: ["video_id"],
    },
    async run(ctx, args, signal) {
      const id = str(args["video_id"], 80);
      if (!id) return { text: "video_id is required.", isError: true };
      const res = await requestJson(
        ctx,
        `${ctx.baseUrl}/videos?part=snippet,contentDetails,statistics,status&id=${encodeURIComponent(id)}`,
        { method: "GET" },
        signal,
      );
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "list_playlists",
    inputSchema: {
      type: "object",
      properties: {
        channel_id: { type: "string" },
        max_results: { type: "integer", minimum: 1, maximum: 25, default: 15 },
      },
    },
    async run(ctx, args, signal) {
      const channelId = str(args["channel_id"], 80);
      const max = Math.min(25, Math.max(1, Number(args["max_results"]) || 15));
      const url = new URL(`${ctx.baseUrl}/playlists`);
      url.searchParams.set("part", "snippet,contentDetails,status");
      if (channelId) url.searchParams.set("channelId", channelId);
      else url.searchParams.set("mine", "true");
      url.searchParams.set("maxResults", String(max));
      const res = await requestJson(ctx, url.toString(), { method: "GET" }, signal);
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "list_playlist_items",
    inputSchema: {
      type: "object",
      properties: {
        playlist_id: { type: "string" },
        max_results: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      },
      required: ["playlist_id"],
    },
    async run(ctx, args, signal) {
      const playlistId = str(args["playlist_id"], 120);
      if (!playlistId) return { text: "playlist_id is required.", isError: true };
      const max = Math.min(50, Math.max(1, Number(args["max_results"]) || 20));
      const url = new URL(`${ctx.baseUrl}/playlistItems`);
      url.searchParams.set("part", "snippet,contentDetails");
      url.searchParams.set("playlistId", playlistId);
      url.searchParams.set("maxResults", String(max));
      const res = await requestJson(ctx, url.toString(), { method: "GET" }, signal);
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "list_subscriptions",
    inputSchema: {
      type: "object",
      properties: {
        max_results: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      },
    },
    async run(ctx, args, signal) {
      const max = Math.min(50, Math.max(1, Number(args["max_results"]) || 20));
      const res = await requestJson(
        ctx,
        `${ctx.baseUrl}/subscriptions?part=snippet&mine=true&maxResults=${max}`,
        { method: "GET" },
        signal,
      );
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "list_captions",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string" },
        caption_id: { type: "string" },
      },
      required: ["video_id"],
    },
    async run(ctx, args, signal) {
      const videoId = str(args["video_id"], 80);
      const captionId = str(args["caption_id"], 120);
      if (!videoId) return { text: "video_id is required.", isError: true };
      if (captionId) {
        const dl = await requestText(ctx, `${ctx.baseUrl}/captions/${encodeURIComponent(captionId)}?tfmt=srt`, signal);
        if (!dl.ok) return { text: `HTTP ${dl.status}: ${dl.text.slice(0, 240)}`, isError: true };
        return { text: dl.text, isError: false };
      }
      const res = await requestJson(
        ctx,
        `${ctx.baseUrl}/captions?part=snippet&videoId=${encodeURIComponent(videoId)}`,
        { method: "GET" },
        signal,
      );
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "list_comment_threads",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string" },
        max_results: { type: "integer", minimum: 1, maximum: 30, default: 15 },
      },
      required: ["video_id"],
    },
    async run(ctx, args, signal) {
      const videoId = str(args["video_id"], 80);
      if (!videoId) return { text: "video_id is required.", isError: true };
      const max = Math.min(30, Math.max(1, Number(args["max_results"]) || 15));
      const res = await requestJson(
        ctx,
        `${ctx.baseUrl}/commentThreads?part=snippet&videoId=${encodeURIComponent(videoId)}&maxResults=${max}&textFormat=plainText`,
        { method: "GET" },
        signal,
      );
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "create_playlist",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        description: { type: "string" },
        privacy_status: { type: "string", enum: ["private", "unlisted", "public"], default: "private" },
      },
      required: ["title"],
    },
    async run(ctx, args, signal) {
      const title = str(args["title"], 150);
      const description = str(args["description"], 2000);
      const privacyStatus = str(args["privacy_status"], 20) || "private";
      if (!title) return { text: "title is required.", isError: true };
      const res = await requestJson(
        ctx,
        `${ctx.baseUrl}/playlists?part=snippet,status`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            snippet: { title, ...(description ? { description } : {}) },
            status: { privacyStatus },
          }),
        },
        signal,
      );
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "add_playlist_item",
    inputSchema: {
      type: "object",
      properties: {
        playlist_id: { type: "string" },
        video_id: { type: "string" },
      },
      required: ["playlist_id", "video_id"],
    },
    async run(ctx, args, signal) {
      const playlistId = str(args["playlist_id"], 120);
      const videoId = str(args["video_id"], 80);
      if (!playlistId || !videoId) return { text: "playlist_id and video_id are required.", isError: true };
      const res = await requestJson(
        ctx,
        `${ctx.baseUrl}/playlistItems?part=snippet`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            snippet: {
              playlistId,
              resourceId: { kind: "youtube#video", videoId },
            },
          }),
        },
        signal,
      );
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "update_video",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
        privacy_status: { type: "string", enum: ["private", "unlisted", "public"] },
      },
      required: ["video_id"],
    },
    async run(ctx, args, signal) {
      const id = str(args["video_id"], 80);
      if (!id) return { text: "video_id is required.", isError: true };
      const current = await requestJson(ctx, `${ctx.baseUrl}/videos?part=snippet,status&id=${encodeURIComponent(id)}`, { method: "GET" }, signal);
      if (!current.ok) return apiFailure(current.status, current.data, current.text);
      const items = Array.isArray((current.data as Record<string, unknown> | null)?.["items"])
        ? ((current.data as Record<string, unknown>)["items"] as Array<Record<string, unknown>>)
        : [];
      if (!items[0]) return { text: `Video ${id} was not found.`, isError: true };
      const prevSnippet = (items[0]["snippet"] ?? {}) as Record<string, unknown>;
      const prevStatus = (items[0]["status"] ?? {}) as Record<string, unknown>;
      const nextTitle = str(args["title"], 100) || str(prevSnippet["title"], 100);
      const nextDesc = typeof args["description"] === "string" ? args["description"] : (typeof prevSnippet["description"] === "string" ? prevSnippet["description"] : "");
      const nextPrivacy = str(args["privacy_status"], 20) || str(prevStatus["privacyStatus"], 20) || "private";
      const res = await requestJson(
        ctx,
        `${ctx.baseUrl}/videos?part=snippet,status`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id,
            snippet: {
              ...prevSnippet,
              title: nextTitle,
              description: nextDesc,
              categoryId: str(prevSnippet["categoryId"], 20) || "22",
            },
            status: {
              ...prevStatus,
              privacyStatus: nextPrivacy,
            },
          }),
        },
        signal,
      );
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
  {
    name: "post_comment",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string" },
        text: { type: "string" },
      },
      required: ["video_id", "text"],
    },
    async run(ctx, args, signal) {
      const videoId = str(args["video_id"], 80);
      const text = str(args["text"], 2000);
      if (!videoId || !text) return { text: "video_id and text are required.", isError: true };
      const res = await requestJson(
        ctx,
        `${ctx.baseUrl}/commentThreads?part=snippet`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            snippet: {
              videoId,
              topLevelComment: {
                snippet: { textOriginal: text },
              },
            },
          }),
        },
        signal,
      );
      if (!res.ok) return apiFailure(res.status, res.data, res.text);
      return { text: JSON.stringify(res.data), isError: false };
    },
  },
];

// ---------------------------------------------------------------------------------------------------------- Cloudflare REST driver

function cfUnwrap(res: { ok: boolean; status: number; data: unknown; text: string }): { text: string; isError: boolean } {
  if (!res.ok) {
    if (res.data && typeof res.data === "object") {
      const errs = (res.data as Record<string, unknown>)["errors"];
      if (Array.isArray(errs) && errs[0] && typeof errs[0] === "object") {
        const msg = str((errs[0] as Record<string, unknown>)["message"], 240);
        if (msg) return { text: `Cloudflare HTTP ${res.status}: ${msg}`, isError: true };
      }
    }
    return apiFailure(res.status, res.data, res.text);
  }
  if (res.data && typeof res.data === "object") {
    const envelope = res.data as Record<string, unknown>;
    if (envelope["success"] === false) {
      const errs = Array.isArray(envelope["errors"]) ? (envelope["errors"] as Array<Record<string, unknown>>) : [];
      const msg = errs.map((e) => str(e["message"], 200)).filter(Boolean).join("; ") || "Cloudflare API reported success=false";
      return { text: msg, isError: true };
    }
    return { text: JSON.stringify(envelope["result"] ?? envelope), isError: false };
  }
  return { text: res.text || "{}", isError: false };
}

async function resolveCloudflareAccountId(ctx: RestContext, given: unknown, signal: AbortSignal): Promise<string> {
  const explicit = str(given, 80);
  if (explicit) return explicit;
  const res = await requestJson(ctx, `${ctx.baseUrl}/accounts?per_page=5`, { method: "GET" }, signal);
  if (!res.ok) throw new ConnectorError(`Could not list Cloudflare accounts (HTTP ${res.status}). Pass account_id explicitly.`);
  const list = Array.isArray((res.data as Record<string, unknown> | null)?.["result"])
    ? ((res.data as Record<string, unknown>)["result"] as Array<Record<string, unknown>>)
    : [];
  const id = str(list[0]?.["id"], 80);
  if (!id) throw new ConnectorError("No accessible Cloudflare account was found for this token.");
  return id;
}

const CLOUDFLARE_TOOLS: readonly DriverTool[] = [
  {
    name: "verify_account",
    inputSchema: { type: "object", properties: {} },
    async run(ctx, _args, signal) {
      // Support User API tokens (/user/tokens/verify), Account API tokens (/accounts), and Wrangler OAuth tokens seamlessly!
      let accountsResult: unknown = null;
      let accountsError: unknown = null;
      try {
        const acctRes = await requestJson(ctx, `${ctx.baseUrl}/accounts?per_page=10`, { method: "GET" }, signal);
        if (acctRes.ok && (acctRes.data as Record<string, unknown> | null)?.["success"] !== false) {
          accountsResult = (acctRes.data as Record<string, unknown> | null)?.["result"] ?? acctRes.data;
        }
      } catch (err) {
        accountsError = err;
      }

      let tokenStatus: unknown = null;
      try {
        const verifyRes = await requestJson(ctx, `${ctx.baseUrl}/user/tokens/verify`, { method: "GET" }, signal);
        if (verifyRes.ok && (verifyRes.data as Record<string, unknown> | null)?.["success"] !== false) {
          tokenStatus = (verifyRes.data as Record<string, unknown> | null)?.["result"] ?? verifyRes.data;
        }
      } catch (err) {
        if (!accountsResult) throw err;
      }

      if (!accountsResult && !tokenStatus) {
        if (accountsError) throw accountsError;
        return { text: "Cloudflare token could not verify user or account access.", isError: true };
      }
      return { text: JSON.stringify({ verified: true, token: tokenStatus, accounts: accountsResult }), isError: false };
    },
  },
  {
    name: "list_zones",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        per_page: { type: "integer", minimum: 1, maximum: 50, default: 25 },
      },
    },
    async run(ctx, args, signal) {
      const url = new URL(`${ctx.baseUrl}/zones`);
      const name = str(args["name"], 253);
      if (name) url.searchParams.set("name", name);
      url.searchParams.set("per_page", String(Math.min(50, Math.max(1, Number(args["per_page"]) || 25))));
      return cfUnwrap(await requestJson(ctx, url.toString(), { method: "GET" }, signal));
    },
  },
  {
    name: "list_dns_records",
    inputSchema: {
      type: "object",
      properties: {
        zone_id: { type: "string" },
        type: { type: "string" },
        name: { type: "string" },
      },
      required: ["zone_id"],
    },
    async run(ctx, args, signal) {
      const zoneId = str(args["zone_id"], 80);
      if (!zoneId) return { text: "zone_id is required.", isError: true };
      const url = new URL(`${ctx.baseUrl}/zones/${encodeURIComponent(zoneId)}/dns_records`);
      const recType = str(args["type"], 16).toUpperCase();
      const recName = str(args["name"], 253);
      if (recType) url.searchParams.set("type", recType);
      if (recName) url.searchParams.set("name", recName);
      url.searchParams.set("per_page", "100");
      return cfUnwrap(await requestJson(ctx, url.toString(), { method: "GET" }, signal));
    },
  },
  {
    name: "list_workers",
    inputSchema: {
      type: "object",
      properties: { account_id: { type: "string" } },
    },
    async run(ctx, args, signal) {
      const accountId = await resolveCloudflareAccountId(ctx, args["account_id"], signal);
      return cfUnwrap(await requestJson(ctx, `${ctx.baseUrl}/accounts/${encodeURIComponent(accountId)}/workers/scripts`, { method: "GET" }, signal));
    },
  },
  {
    name: "list_pages_projects",
    inputSchema: {
      type: "object",
      properties: { account_id: { type: "string" } },
    },
    async run(ctx, args, signal) {
      const accountId = await resolveCloudflareAccountId(ctx, args["account_id"], signal);
      return cfUnwrap(await requestJson(ctx, `${ctx.baseUrl}/accounts/${encodeURIComponent(accountId)}/pages/projects`, { method: "GET" }, signal));
    },
  },
  {
    name: "list_kv_namespaces",
    inputSchema: {
      type: "object",
      properties: { account_id: { type: "string" } },
    },
    async run(ctx, args, signal) {
      const accountId = await resolveCloudflareAccountId(ctx, args["account_id"], signal);
      return cfUnwrap(await requestJson(ctx, `${ctx.baseUrl}/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces`, { method: "GET" }, signal));
    },
  },
  {
    name: "list_d1_databases",
    inputSchema: {
      type: "object",
      properties: { account_id: { type: "string" } },
    },
    async run(ctx, args, signal) {
      const accountId = await resolveCloudflareAccountId(ctx, args["account_id"], signal);
      return cfUnwrap(await requestJson(ctx, `${ctx.baseUrl}/accounts/${encodeURIComponent(accountId)}/d1/database`, { method: "GET" }, signal));
    },
  },
  {
    name: "list_tunnels",
    inputSchema: {
      type: "object",
      properties: { account_id: { type: "string" } },
    },
    async run(ctx, args, signal) {
      const accountId = await resolveCloudflareAccountId(ctx, args["account_id"], signal);
      return cfUnwrap(
        await requestJson(ctx, `${ctx.baseUrl}/accounts/${encodeURIComponent(accountId)}/cfd_tunnel?is_deleted=false`, { method: "GET" }, signal),
      );
    },
  },
  {
    name: "reset_zone_cache",
    inputSchema: {
      type: "object",
      properties: {
        zone_id: { type: "string" },
        files: { type: "array", items: { type: "string" } },
        purge_everything: { type: "boolean", default: false },
      },
      required: ["zone_id"],
    },
    async run(ctx, args, signal) {
      const zoneId = str(args["zone_id"], 80);
      if (!zoneId) return { text: "zone_id is required.", isError: true };
      const files = Array.isArray(args["files"]) ? args["files"].map((f) => str(f, 500)).filter(Boolean) : [];
      const purgeAll = args["purge_everything"] === true;
      if (files.length === 0 && !purgeAll) {
        return { text: "Provide files array or set purge_everything=true.", isError: true };
      }
      const payload = purgeAll ? { purge_everything: true } : { files };
      return cfUnwrap(
        await requestJson(
          ctx,
          `${ctx.baseUrl}/zones/${encodeURIComponent(zoneId)}/purge_cache`,
          { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) },
          signal,
        ),
      );
    },
  },
  {
    name: "create_dns_record",
    inputSchema: {
      type: "object",
      properties: {
        zone_id: { type: "string" },
        type: { type: "string", enum: ["A", "AAAA", "CNAME", "TXT", "MX", "SRV", "CAA", "NS"] },
        name: { type: "string" },
        content: { type: "string" },
        ttl: { type: "integer", default: 1 },
        proxied: { type: "boolean", default: false },
        priority: { type: "integer" },
      },
      required: ["zone_id", "type", "name", "content"],
    },
    async run(ctx, args, signal) {
      const zoneId = str(args["zone_id"], 80);
      const recType = str(args["type"], 16).toUpperCase();
      const name = str(args["name"], 253);
      const content = str(args["content"], 2048);
      if (!zoneId || !recType || !name || !content) {
        return { text: "zone_id, type, name and content are required.", isError: true };
      }
      const body: Record<string, unknown> = {
        type: recType,
        name,
        content,
        ttl: Number.isInteger(Number(args["ttl"])) ? Number(args["ttl"]) : 1,
        proxied: args["proxied"] === true,
      };
      if (args["priority"] !== undefined) body["priority"] = Number(args["priority"]);
      return cfUnwrap(
        await requestJson(
          ctx,
          `${ctx.baseUrl}/zones/${encodeURIComponent(zoneId)}/dns_records`,
          { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
          signal,
        ),
      );
    },
  },
  {
    name: "update_dns_record",
    inputSchema: {
      type: "object",
      properties: {
        zone_id: { type: "string" },
        record_id: { type: "string" },
        type: { type: "string", enum: ["A", "AAAA", "CNAME", "TXT", "MX", "SRV", "CAA", "NS"] },
        name: { type: "string" },
        content: { type: "string" },
        ttl: { type: "integer" },
        proxied: { type: "boolean" },
      },
      required: ["zone_id", "record_id"],
    },
    async run(ctx, args, signal) {
      const zoneId = str(args["zone_id"], 80);
      const recordId = str(args["record_id"], 80);
      if (!zoneId || !recordId) return { text: "zone_id and record_id are required.", isError: true };
      const patch: Record<string, unknown> = {};
      if (typeof args["type"] === "string" && args["type"].trim()) patch["type"] = str(args["type"], 16).toUpperCase();
      if (typeof args["name"] === "string" && args["name"].trim()) patch["name"] = str(args["name"], 253);
      if (typeof args["content"] === "string" && args["content"].trim()) patch["content"] = str(args["content"], 2048);
      if (args["ttl"] !== undefined) patch["ttl"] = Number(args["ttl"]);
      if (typeof args["proxied"] === "boolean") patch["proxied"] = args["proxied"];
      return cfUnwrap(
        await requestJson(
          ctx,
          `${ctx.baseUrl}/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
          { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) },
          signal,
        ),
      );
    },
  },
  {
    name: "delete_dns_record",
    inputSchema: {
      type: "object",
      properties: {
        zone_id: { type: "string" },
        record_id: { type: "string" },
      },
      required: ["zone_id", "record_id"],
    },
    async run(ctx, args, signal) {
      const zoneId = str(args["zone_id"], 80);
      const recordId = str(args["record_id"], 80);
      if (!zoneId || !recordId) return { text: "zone_id and record_id are required.", isError: true };
      return cfUnwrap(
        await requestJson(
          ctx,
          `${ctx.baseUrl}/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
          { method: "DELETE" },
          signal,
        ),
      );
    },
  },
];

const DRIVERS: Record<Exclude<RestDriverId, "ssh">, readonly DriverTool[]> = {
  gmail: GMAIL_TOOLS,
  google_drive: GOOGLE_DRIVE_TOOLS,
  google_colab: GOOGLE_COLAB_TOOLS,
  youtube: YOUTUBE_TOOLS,
  cloudflare: CLOUDFLARE_TOOLS,
  hostinger: HOSTINGER_TOOLS,
};

export function openRestDriver(
  driver: RestDriverId,
  baseUrl: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
  sshStore?: SshHostStore,
): LiveConnection {
  if (driver === "ssh") {
    return openSshDriver(sshStore ?? new SshHostStore(null));
  }
  const table = DRIVERS[driver];
  const byName = new Map(table.map((t) => [t.name, t]));
  const ctx: RestContext = { baseUrl: baseUrl.replace(/\/+$/, ""), token, fetchImpl };
  return {
    async tools(): Promise<ServerTool[]> {
      return table.map((t) => ({ name: t.name, inputSchema: t.inputSchema }));
    },
    async call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string; isError: boolean }> {
      const found = byName.get(name);
      if (!found) throw new ConnectorError(`Unknown tool ${name.slice(0, 60)}.`);
      return found.run(ctx, args, signal);
    },
    async close(): Promise<void> {
      // Stateless HTTPS REST driver; no persistent socket to close.
    },
  };
}
