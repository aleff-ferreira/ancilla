import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FileError, listFolder, resolveInRoot, serveProjectFile, writeProjectFile } from "../src/files.js";

describe("M3 files.ts symlink confinement and RFC 9110 Range handling", () => {
  it("hides symlinks escaping workspace root in listFolder while preserving internal files", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "ancilla-files-root-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "ancilla-files-out-"));
    try {
      await writeFile(join(workDir, "inside.txt"), "safe");
      await writeFile(join(outsideDir, "secret.txt"), "top-secret");
      await symlink(join(outsideDir, "secret.txt"), join(workDir, "escape-file.txt"));
      await symlink(outsideDir, join(workDir, "escape-dir"));
      await symlink(join(workDir, "inside.txt"), join(workDir, "internal-link.txt"));

      const listing = await listFolder(workDir, workDir, ".");
      const names = listing.entries.map((e) => e.name);
      assert.ok(names.includes("inside.txt"));
      assert.ok(names.includes("internal-link.txt"));
      assert.equal(names.includes("escape-file.txt"), false);
      assert.equal(names.includes("escape-dir"), false);
    } finally {
      await rm(workDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("blocks resolveInRoot({ mustExist: false }) across symlinked ancestors or dangling symlinks outside root", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "ancilla-resolve-root-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "ancilla-resolve-out-"));
    try {
      await mkdir(join(workDir, "sub"), { recursive: true });
      await symlink(outsideDir, join(workDir, "escape-parent"));
      await symlink(join(outsideDir, "future-secret.txt"), join(workDir, "dangling-escape.txt"));

      await assert.rejects(
        () => resolveInRoot(workDir, "escape-parent/new-file.txt", workDir, { mustExist: false }),
        (err: unknown) => err instanceof FileError && err.status === 403,
      );
      await assert.rejects(
        () => resolveInRoot(workDir, "dangling-escape.txt", workDir, { mustExist: false }),
        (err: unknown) => err instanceof FileError && err.status === 403,
      );

      const safeNew = await resolveInRoot(workDir, "sub/new-file.txt", workDir, { mustExist: false });
      assert.equal(safeNew.rel, "sub/new-file.txt");

      // Multi-hop dangling symlinks & intermediate escaping symlinks must all be blocked with 403
      await symlink(join(workDir, "dangling-escape.txt"), join(workDir, "hop-link.txt"));
      await symlink(join(outsideDir, "newsub"), join(workDir, "dangling-dir-out"));
      await symlink(join(workDir, "dangling-dir-out"), join(workDir, "dir-hop"));
      await symlink("escape-parent/new-file.txt", join(workDir, "dangling-via-escape-dir.txt"));
      await symlink("escape-parent/../inside.txt", join(workDir, "tricky-dotdot.txt"));
      await symlink("../../outside-rel/new.txt", join(workDir, "sub", "rel-escape.txt"));
      await symlink(join(workDir, "sub", "rel-escape.txt"), join(workDir, "hop-rel-escape.txt"));
      await symlink(join(workDir, "loop-b"), join(workDir, "loop-a"));
      await symlink(join(workDir, "loop-a"), join(workDir, "loop-b"));

      for (const badPath of [
        "hop-link.txt",
        "dir-hop/file.txt",
        "dangling-via-escape-dir.txt",
        "tricky-dotdot.txt",
        "hop-rel-escape.txt",
        "loop-a",
        "loop-a/file.txt",
      ]) {
        await assert.rejects(
          () => resolveInRoot(workDir, badPath, workDir, { mustExist: false }),
          (err: unknown) => err instanceof FileError && err.status === 403,
          `expected 403 for ${badPath}`,
        );
      }

      // Valid 2-hop internal dangling symlink staying inside root resolves cleanly
      await symlink("sub/internal-new.txt", join(workDir, "internal-dangling.txt"));
      await symlink("internal-dangling.txt", join(workDir, "internal-hop.txt"));
      const safeHop = await resolveInRoot(workDir, "internal-hop.txt", workDir, { mustExist: false });
      assert.equal(safeHop.rel, "sub/internal-new.txt");
    } finally {
      await rm(workDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("returns HTTP 416 with Content-Range bytes */<size> on out-of-bounds, inverted, zero-suffix, and 0-byte Range requests", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "ancilla-range-"));
    await writeFile(join(workDir, "sample.txt"), "0123456789");
    await writeFile(join(workDir, "empty.txt"), "");

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const target = req.url === "/empty" ? "empty.txt" : "sample.txt";
      serveProjectFile(req, res, workDir, workDir, target).catch((err) => {
        if (!res.headersSent) res.writeHead(err instanceof FileError ? err.status : 500);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      for (const range of ["bytes=1000-2000", "bytes=10-15", "bytes=8-3", "bytes=-0"]) {
        const res = await fetch(`${base}/sample`, { headers: { range } });
        assert.equal(res.status, 416, `expected 416 for ${range}`);
        assert.equal(res.headers.get("content-range"), "bytes */10");
        assert.equal(await res.text(), "");
      }

      const emptyRange = await fetch(`${base}/empty`, { headers: { range: "bytes=0-0" } });
      assert.equal(emptyRange.status, 416);
      assert.equal(emptyRange.headers.get("content-range"), "bytes */0");

      const validRange = await fetch(`${base}/sample`, { headers: { range: "bytes=2-5" } });
      assert.equal(validRange.status, 206);
      assert.equal(validRange.headers.get("content-range"), "bytes 2-5/10");
      assert.equal(await validRange.text(), "2345");

      const suffixRange = await fetch(`${base}/sample`, { headers: { range: "bytes=-3" } });
      assert.equal(suffixRange.status, 206);
      assert.equal(suffixRange.headers.get("content-range"), "bytes 7-9/10");
      assert.equal(await suffixRange.text(), "789");

      // HEAD range request returns 206 with Content-Range/Content-Length and empty body
      const headRange = await fetch(`${base}/sample`, { method: "HEAD", headers: { range: "bytes=2-5" } });
      assert.equal(headRange.status, 206);
      assert.equal(headRange.headers.get("content-range"), "bytes 2-5/10");
      assert.equal(headRange.headers.get("content-length"), "4");
      assert.equal(await headRange.text(), "");

      // Syntactically empty Range: bytes=- falls back to 200 full payload
      const emptySpecRange = await fetch(`${base}/sample`, { headers: { range: "bytes=-" } });
      assert.equal(emptySpecRange.status, 200);
      assert.equal(await emptySpecRange.text(), "0123456789");
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("blocks chained multi-hop dangling symlinks and absolute internal .. escapes, and enforces writeProjectFile 409/413", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "ancilla-files-adv-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "ancilla-files-adv-out-"));
    try {
      await mkdir(join(workDir, "sub"), { recursive: true });
      await writeFile(join(workDir, "inside.txt"), "initial");
      // Chained multi-hop dangling symlink: hop1 -> sub/hop2 -> ../../outside/missing
      await symlink(join("..", "..", outsideDir.split("/").pop()!, "missing.txt"), join(workDir, "sub", "hop2.txt"));
      await symlink(join("sub", "hop2.txt"), join(workDir, "hop1.txt"));
      await assert.rejects(
        () => resolveInRoot(workDir, "hop1.txt", workDir, { mustExist: false }),
        (err: unknown) => err instanceof FileError && err.status === 403,
      );

      // Absolute internal symlink containing '..' escaping workspace root
      await symlink(join(workDir, "sub", "..", "..", outsideDir.split("/").pop()!, "escape.txt"), join(workDir, "abs-dotdot-escape.txt"));
      await assert.rejects(
        () => resolveInRoot(workDir, "abs-dotdot-escape.txt", workDir, { mustExist: false }),
        (err: unknown) => err instanceof FileError && err.status === 403,
      );

      // Absolute internal symlink containing '..' staying inside workspace root succeeds
      await symlink(join(workDir, "sub", "..", "inside.txt"), join(workDir, "abs-dotdot-safe.txt"));
      const safeAbs = await resolveInRoot(workDir, "abs-dotdot-safe.txt", workDir, { mustExist: false });
      assert.equal(safeAbs.rel, "inside.txt");

      // writeProjectFile 409 fileChanged optimistic concurrency conflict
      const st = await stat(join(workDir, "inside.txt"));
      await assert.rejects(
        () => writeProjectFile(workDir, workDir, "inside.txt", "updated", Math.round(st.mtimeMs) - 5000),
        (err: unknown) => err instanceof FileError && err.status === 409 && err.kind === "fileChanged",
      );

      // writeProjectFile 413 max-size rejection (> 5 MiB)
      const tooBig = "x".repeat(5 * 1024 * 1024 + 1);
      await assert.rejects(
        () => writeProjectFile(workDir, workDir, "inside.txt", tooBig, null),
        (err: unknown) => err instanceof FileError && err.status === 413,
      );
    } finally {
      await rm(workDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });
});
