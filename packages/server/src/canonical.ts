import { createHash } from "node:crypto";

/**
 * Canonical text and hash pinning, shared by everything that binds an approval to exact content: the connector gate (a change to
 * an account) and the Sentinel (a standing order). It depends on nothing but `node:crypto`, so a process that only needs to
 * check a pin does not load the assistant's store or the daemon with it.
 */

/** The arguments as one text that is the same whatever order the keys came in. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .filter((key) => object[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** What a gate approval is bound to: the connector, the tool and every argument. */
export function hashOf(connector: string, tool: string, args: Record<string, unknown>): string {
  return createHash("sha256").update(canonical({ connector, tool, args })).digest("hex");
}

/** The pin of a standing order: the hash of its canonical text. An edit of any field is a different pin. */
export function pinOf(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}
