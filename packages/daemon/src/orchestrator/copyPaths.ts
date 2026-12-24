import { homedir } from "node:os";

/** Replaces a folder's path in a text by another, however its separators are written, but not a longer name's beginning. */
function swapPath(text: string, from: string, to: string): string {
  const windows = /^[a-z]:/i.test(from);
  const steps = from.split(/[\\/]+/).map((step) => step.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const path = new RegExp(`(?<![\\w.-])${steps.join(windows ? "[\\\\/]+" : "/")}(?![\\w-]|\\.\\w)`, windows ? "gi" : "g");
  // Written the way it was found: "C:/x", "C:\\x", or "C:\\\\x" inside JSON.
  return text.replace(path, (found) => to.replaceAll("\\", !windows || /\\\\/.test(found) ? "\\\\" : found.includes("\\") ? "\\" : "/"));
}

/**
 * Speaks of the project in terms of an agent's own copy, and of the copy in terms of the project. The request, or the
 * Lead, may name the project by its full path. An agent that took it at its word would leave its copy and change the
 * project itself, and what it reports of its copy means nothing to anyone else.
 */
export function pathsOfCopy(projectRoots: readonly string[], copy: string): { into: (text: string) => string; outOf: (text: string) => string } {
  const home = homedir().replace(/[\\/]+$/, "");
  const names = [...new Set(projectRoots.map((root) => root.replace(/[\\/]+$/, "")))].filter((root) => /[^\\/]/.test(root));
  const all = names.flatMap((root) => (home && root.startsWith(home) && /^[\\/]./.test(root.slice(home.length)) ? [root, `~${root.slice(home.length)}`] : [root]));
  return {
    into: (text) => all.reduce((said, root) => swapPath(said, root, copy), text),
    outOf: (text) => (names[0] ? swapPath(text, copy, names[0]) : text),
  };
}
