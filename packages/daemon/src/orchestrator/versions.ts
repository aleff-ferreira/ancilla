/**
 * Comparing what several agents made of one project. Each worked in its own copy from the same start, so equal
 * results are recognised exactly, file by file, without asking a model.
 */

/** Content id of every file an agent changed, by path; null where it deleted the file. */
export type ChangedFiles = Readonly<Record<string, string | null>>;

export interface VersionDifference {
  path: string;
  /** Versions with the same result for this file, as indexes into the compared list, in order of first appearance. */
  groups: Array<{ versions: number[]; state: "changed" | "deleted" | "untouched" }>;
}

export interface VersionComparison {
  /** Files that every version changed in the same way. */
  agreed: string[];
  differing: VersionDifference[];
}

export function compareVersions(versions: readonly ChangedFiles[]): VersionComparison {
  const agreed: string[] = [];
  const differing: VersionDifference[] = [];
  const paths = [...new Set(versions.flatMap((files) => Object.keys(files)))].sort();
  for (const path of paths) {
    const groups = new Map<string, VersionDifference["groups"][number]>();
    versions.forEach((files, index) => {
      const id = Object.hasOwn(files, path) ? files[path] : undefined;
      const state = id === undefined ? "untouched" : id === null ? "deleted" : "changed";
      const key = state === "changed" ? `changed ${id}` : state;
      const group = groups.get(key);
      if (group) group.versions.push(index);
      else groups.set(key, { versions: [index], state });
    });
    if (groups.size === 1) agreed.push(path);
    else differing.push({ path, groups: [...groups.values()] });
  }
  return { agreed, differing };
}

const DID: Record<VersionDifference["groups"][number]["state"], [one: string, several: string]> = {
  changed: ["has its own change", "make the same change"],
  deleted: ["deletes it", "delete it"],
  untouched: ["leaves it as it was", "leave it as it was"],
};

function joinNumbers(indexes: readonly number[]): string {
  const numbers = indexes.map((i) => String(i + 1));
  return numbers.length === 1 ? numbers[0]! : `${numbers.slice(0, -1).join(", ")} and ${numbers.at(-1)}`;
}

/** One line per differing file: which versions share a result and which stand apart. Versions count from 1. */
export function describeDifferences(comparison: VersionComparison, maxFiles = 60): string[] {
  const lines = comparison.differing.slice(0, maxFiles).map(({ path, groups }) => {
    const parts = groups.map(({ versions, state }) => {
      const several = versions.length > 1;
      return `version${several ? "s" : ""} ${joinNumbers(versions)} ${DID[state][several ? 1 : 0]}`;
    });
    return `- \`${path}\`: ${parts.join("; ")}`;
  });
  const more = comparison.differing.length - lines.length;
  return more > 0 ? [...lines, `- and ${more} more files`] : lines;
}
