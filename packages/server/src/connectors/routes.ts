import type { AssistantReply, AssistantRequest } from "../assistant/routes.js";
import type { AssistantService } from "../assistant/service.js";
import { ConflictError, NotFoundError, ValidationError } from "../assistant/store.js";
import { parseTaskSpec } from "../assistant/tasks.js";
import type { AuditLog } from "./audit.js";
import { ConnectorError } from "./connection.js";
import { estimateGceInstanceCost } from "./gcePolicy.js";
import type { ConnectorRegistry } from "./registry.js";

/**
 * The connectors' HTTP surface, under `/api/assistant/connectors`: which accounts are connected, connect (the token is in the
 * request and in no answer), test, switch Off or Read, disconnect, what was done (the activity list), and a text box to ask a
 * connected account something, as the voice's `use_connector` does. Like the assistant's it is a function from a request to a
 * reply; authentication, host checks and CORS are in front of it, for every `/api` request.
 */

const PREFIX = "/api/assistant/connectors";
const ID = /^\/([A-Za-z0-9_-]{1,40})$/;

export function isConnectorPath(path: string): boolean {
  return path === PREFIX || path.startsWith(`${PREFIX}/`);
}

export interface ConnectorRouteDeps {
  registry: ConnectorRegistry;
  audit: AuditLog;
  /** The assistant, made if it does not exist yet; null when it cannot be opened. */
  assistant: () => AssistantService | null;
  /** The folder a task is started in when none is named: the project last worked in, or null. */
  project: () => string | null;
}

function failure(error: unknown): AssistantReply {
  if (error instanceof ValidationError) return { status: 400, body: { error: error.message, kind: "invalid", field: error.field } };
  if (error instanceof ConflictError) return { status: 409, body: { error: error.message, kind: "conflict" } };
  if (error instanceof NotFoundError) return { status: 404, body: { error: error.message, kind: "not_found" } };
  if (error instanceof ConnectorError) return { status: 422, body: { error: error.message, kind: "connector_failed" } };
  throw error;
}

export async function handleConnectors(deps: ConnectorRouteDeps, req: AssistantRequest): Promise<AssistantReply> {
  const sub = req.path.slice(PREFIX.length);
  const { registry } = deps;
  try {
    if (req.method === "GET" && sub === "") {
      return { status: 200, body: { connectors: await registry.viewsWithQuickAuth(), storage: registry.storage() } };
    }
    if (req.method === "GET" && sub === "/activity") {
      const wanted = Number(req.query.get("limit") ?? 50);
      return { status: 200, body: { entries: deps.audit.recent(Number.isFinite(wanted) ? Math.min(200, Math.max(1, Math.floor(wanted))) : 50) } };
    }
    if (req.method === "POST" && sub === "/oauth/google-suite") {
      const body = await req.body();
      return {
        status: 200,
        body: await registry.startGoogleSuiteOAuth({
          connectors: body["connectors"],
          redirectUri: body["redirectUri"],
        }),
      };
    }
    if (req.method === "POST" && sub === "/oauth/google-client") {
      const body = await req.body();
      const clear = body["clear"] === true;
      registry.setOAuthClient("gmail", clear ? null : { clientId: body["clientId"], clientSecret: body["clientSecret"] });
      return { status: 200, body: { connectors: await registry.viewsWithQuickAuth() } };
    }
    if (req.method === "GET" && sub === "/ssh/setup") {
      return { status: 200, body: await registry.sshSetup() };
    }
    if (req.method === "POST" && sub === "/ssh/keygen") {
      return { status: 200, body: await registry.sshGenerateKey() };
    }
    if (req.method === "POST" && sub === "/ssh/hosts") {
      const body = await req.body();
      return { status: 200, body: await registry.sshSaveHost(body) };
    }
    const sshHostAct = sub.match(/^\/ssh\/hosts\/([A-Za-z0-9._@-]{1,80})(?:\/(test))?$/);
    if (sshHostAct) {
      const hostId = decodeURIComponent(sshHostAct[1] as string);
      if (req.method === "POST" && sshHostAct[2] === "test") {
        return { status: 200, body: await registry.sshTestHost(hostId) };
      }
      if (req.method === "DELETE" && !sshHostAct[2]) {
        return { status: 200, body: await registry.sshRemoveHost(hostId) };
      }
    }
    if (req.method === "GET" && sub === "/google_compute/policy") {
      return { status: 200, body: { policy: registry.gcePolicy.get() } };
    }
    if (req.method === "PATCH" && sub === "/google_compute/policy") {
      const body = await req.body();
      const updated = registry.gcePolicy.update(body);
      deps.audit.add({ at: Date.now(), kind: "policy", connector: "google_compute", ok: true, note: "updated GCE resource policy" });
      return { status: 200, body: { policy: updated } };
    }
    if (req.method === "GET" && sub === "/google_compute/leases") {
      const includeClosed = req.query.get("all") === "1" || req.query.get("all") === "true";
      registry.gceLeases.reload();
      return { status: 200, body: { leases: registry.gceLeases.list(includeClosed) } };
    }
    if (req.method === "POST" && sub === "/google_compute/reap") {
      const body = await req.body();
      const dryRun = body["dryRun"] === true;
      const report = await registry.gceReaper.sweep({ dryRun });
      return { status: 200, body: { report } };
    }
    if (req.method === "POST" && sub === "/google_compute/estimate") {
      const body = await req.body();
      const machineType = typeof body["machineType"] === "string" ? body["machineType"] : "e2-small";
      const zone = typeof body["zone"] === "string" ? body["zone"] : "us-east1-b";
      const ttlMinutes = typeof body["ttlMinutes"] === "number" ? body["ttlMinutes"] : undefined;
      const diskGb = typeof body["diskGb"] === "number" ? body["diskGb"] : undefined;
      const rawDiskType = body["diskType"];
      const diskType =
        rawDiskType === "pd-standard" || rawDiskType === "pd-balanced" || rawDiskType === "pd-ssd"
          ? rawDiskType
          : undefined;
      return {
        status: 200,
        body: {
          estimate: estimateGceInstanceCost({
            machineType,
            zone,
            ...(ttlMinutes !== undefined ? { ttlMinutes } : {}),
            ...(diskGb !== undefined ? { diskGb } : {}),
            ...(diskType !== undefined ? { diskType } : {}),
          }),
        },
      };
    }
    if (req.method === "POST" && sub === "/ask") {
      const body = await req.body();
      const connector = typeof body["connector"] === "string" ? body["connector"].trim() : "";
      const goal = typeof body["goal"] === "string" ? body["goal"].trim() : "";
      const title = typeof body["title"] === "string" ? body["title"].trim().slice(0, 120) : "";
      if (connector === "") throw new ValidationError("connector", "connector must name a connected account");
      if (goal.length < 3) throw new ValidationError("goal", "goal must say what to find out");
      const assistant = deps.assistant();
      const exec = assistant?.executive;
      if (!assistant || !exec) return { status: 503, body: { error: "Tasks need an agent host, and this server was not given one.", kind: "tasks_unavailable" } };
      const ready = await exec.connectorAvailable(connector);
      if (!ready.ok) return { status: 409, body: { error: ready.reason ?? "That account cannot be used right now.", kind: "connector_unavailable" } };
      const spec = parseTaskSpec({ goal, cwd: deps.project(), ...(title ? { title } : {}) }, assistant.store.getProfile(), (c) => assistant.projectKey(c), { allowGeneral: true });
      // Typed in this box by the person: they are here, so a change it asks for is put to them, as it is for a spoken one.
      return { status: 201, body: { task: exec.createConnector(spec, connector, "person") } };
    }
    // What a task is waiting to change, as a card, and the person's answer to it (do, dont, or always for a small reversible change).
    const waiting = sub.match(/^\/question\/([A-Za-z0-9_-]{1,64})$/);
    if (waiting && req.method === "GET") return { status: 200, body: { question: registry.gate.question(waiting[1] as string) } };
    if (waiting && req.method === "POST") {
      registry.gate.answer(waiting[1] as string, (await req.body())["answer"]);
      return { status: 200, body: { ok: true } };
    }
    // Changes that no one was there to look at: they wait here for the person, and run only when this very card is approved.
    if (req.method === "GET" && sub === "/proposals") return { status: 200, body: { proposals: registry.proposals() } };
    const proposal = sub.match(/^\/proposals\/([A-Za-z0-9_-]{1,64})$/);
    if (proposal && req.method === "POST") return { status: 200, body: await registry.answerProposal(proposal[1] as string, (await req.body())["answer"]) };
    const one = sub.match(ID);
    if (one && req.method === "PATCH") {
      const body = await req.body();
      if (body["policy"] === undefined && body["mode"] === undefined) throw new ValidationError("mode", "mode must be off or read, or policy must say which kinds of change to allow");
      if (body["mode"] !== undefined) registry.setMode(one[1] as string, body["mode"]);
      return { status: 200, body: { connector: body["policy"] !== undefined ? registry.setPolicy(one[1] as string, body["policy"]) : registry.view(one[1] as string) } };
    }
    if (one && req.method === "DELETE") {
      const { connector, revoked } = await registry.disconnectAndRevoke(one[1] as string);
      return { status: 200, body: { connector, revoked } };
    }
    const oauthAct = sub.match(/^\/([A-Za-z0-9_-]{1,40})\/oauth\/(client|start|callback)$/);
    if (oauthAct && req.method === "POST") {
      const id = oauthAct[1] as string;
      const step = oauthAct[2];
      const body = await req.body();
      if (step === "client") {
        const clear = body["clear"] === true;
        return {
          status: 200,
          body: {
            connector: registry.setOAuthClient(id, clear ? null : { clientId: body["clientId"], clientSecret: body["clientSecret"] }),
          },
        };
      }
      if (step === "start") {
        return { status: 200, body: await registry.startOAuth(id, { redirectUri: body["redirectUri"] }) };
      }
      return {
        status: 200,
        body: {
          connector: await registry.completeOAuth(id, {
            code: body["code"],
            state: body["state"],
            callbackUrl: body["callbackUrl"],
          }),
        },
      };
    }
    const deviceAct = sub.match(/^\/([A-Za-z0-9_-]{1,40})\/oauth\/device\/(start|poll)$/);
    if (deviceAct && req.method === "POST") {
      const id = deviceAct[1] as string;
      if (deviceAct[2] === "start") {
        return { status: 200, body: await registry.startDeviceOAuth(id) };
      }
      return { status: 200, body: await registry.pollDeviceOAuth(id) };
    }
    const act = sub.match(/^\/([A-Za-z0-9_-]{1,40})\/(connect|test|auto-connect|assist)$/);
    if (act && req.method === "POST") {
      const id = act[1] as string;
      if (act[2] === "connect") return { status: 200, body: { connector: await registry.connect(id, (await req.body())["token"]) } };
      if (act[2] === "auto-connect") return { status: 200, body: { connector: await registry.autoConnect(id) } };
      if (act[2] === "assist") {
        const body = await req.body();
        const plan = registry.companionAssistPlan(id);
        if (body["startTask"] === true) {
          const assistant = deps.assistant();
          const exec = assistant?.executive;
          if (assistant && exec) {
            const spec = parseTaskSpec(
              { title: plan.title, goal: plan.prompt, cwd: deps.project() },
              assistant.store.getProfile(),
              (c) => assistant.projectKey(c),
              { allowGeneral: true },
            );
            return { status: 201, body: { plan, task: exec.create(spec) } };
          }
        }
        return { status: 200, body: { plan } };
      }
      return { status: 200, body: { connector: await registry.test(id) } };
    }
    return { status: 404, body: { error: "Nothing is here.", kind: "not_found" } };
  } catch (error) {
    return failure(error);
  }
}
