import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Finds a folder's path in a text, however its separators are written, with what follows it, but not a longer name's
 * beginning. The function gets what follows and says whether to put `to` in the folder's place.
 */
function swapPath(text: string, from: string, to: string, swaps: (rest: string) => boolean = () => true): string {
  const windows = /^[a-z]:/i.test(from);
  const steps = from.split(/[\\/]+/).map((step) => step.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const path = new RegExp(`(?<![\\w.-])(${steps.join(windows ? "[\\\\/]+" : "/")})(?![\\w-]|\\.\\w)((?:[\\\\/][^\\s"'\`<>|*?:;,()[\\]{}]*)?)`, windows ? "gi" : "g");
  return text.replace(path, (found: string, folder: string, rest: string) => {
    if (!swaps(rest)) return found;
    // Written the way it was found: "C:/x", "C:\\x", or "C:\\\\x" inside JSON.
    const slash = !windows ? null : folder.includes("\\\\") ? "\\\\" : folder.includes("\\") ? "\\" : "/";
    return (slash ? to.replaceAll("\\", slash) : to) + rest;
  });
}

/**
 * Speaks of the project in terms of an agent's own copy, and of the copy in terms of the project. The request, or the
 * Lead, may name the project by its full path. An agent that took it at its word would leave its copy and change the
 * project itself, and what it reports of its copy means nothing to anyone else.
 */
export function pathsOfCopy(projectRoots: readonly string[], copy: string): { into: (text: string) => string; outOf: (text: string) => string } {
  const home = homedir().replace(/[\\/]+$/, "");
  const roots = [...new Set(projectRoots.map((root) => root.replace(/[\\/]+$/, "")))].filter((root) => /[^\\/]/.test(root));
  // A file that git ignores is not in the copy. Named by its full path, it can still be read where it is.
  const inCopy = (root: string) => (rest: string) => {
    const file = rest.replace(/[.\\/]+$/, "");
    return file === "" || existsSync(join(copy, file)) || !existsSync(join(root, file));
  };
  return {
    into: (text) =>
      roots.reduce((said, root) => {
        const swapped = swapPath(said, root, copy, inCopy(root));
        const fromHome = home && root.startsWith(home) ? root.slice(home.length) : "";
        return /^[\\/]./.test(fromHome) ? swapPath(swapped, `~${fromHome}`, copy, inCopy(root)) : swapped;
      }, text),
    outOf: (text) => (roots[0] ? swapPath(text, copy, roots[0]) : text),
  };
}
