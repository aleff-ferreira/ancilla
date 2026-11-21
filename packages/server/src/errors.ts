/**
 * The three errors a request handler turns into a 400, a 404 or a 409. They live in a module of their own, with no imports,
 * so that code which must run on node built-ins only (the standalone Sentinel) can use them without pulling in the assistant.
 * `assistant/store.ts` and `assistant/profile.ts` re-export them, so `instanceof` agrees everywhere.
 */

export class ValidationError extends Error {
  readonly code = "invalid";
  constructor(readonly field: string, message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export class ConflictError extends Error {
  readonly code = "conflict";
  constructor(message: string, readonly detail: { current?: number; duplicateOf?: string } = {}) {
    super(message);
    this.name = "ConflictError";
  }
}

export class NotFoundError extends Error {
  readonly code = "not_found";
  constructor(what: string) {
    super(`${what} was not found`);
    this.name = "NotFoundError";
  }
}
