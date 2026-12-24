// Generated tasks with exact ground truth. Each is seeded, so a held-out set is just a new seed range, and
// scored by code, never by a model.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export function rng(seed) {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (r, list) => list[Math.floor(r() * list.length)];
const chance = (r, p) => r() < p;
function shuffle(r, list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(r() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** The last JSON object in a reply that has the given key. */
export function lastJsonWith(text, key) {
  const found = [];
  for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (ch === "\\") i += 1;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          try {
            const value = JSON.parse(text.slice(start, i + 1));
            if (value && typeof value === "object" && key in value) found.push({ end: i, value });
          } catch {
            /* not JSON */
          }
          break;
        }
      }
    }
  }
  found.sort((a, b) => a.end - b.end);
  return found.at(-1)?.value ?? null;
}

// ── Policy audit: every non-compliant service under dated, amended rules ──────────────────────────────────

const TEAMS = ["atlas", "boreal", "cinder", "delta", "ember", "fjord"];
const month = (y, m) => `${y}-${String(m).padStart(2, "0")}`;

export function auditTask(seed, { services = 90, depends = false, capacity = false } = {}) {
  const r = rng(seed * 7919 + 17);
  const items = Array.from({ length: services }, (_, i) => {
    const tier = pick(r, ["gold", "silver", "silver", "batch"]);
    const region = pick(r, ["eu", "us", "ap"]);
    const pii = chance(r, 0.4);
    const isPublic = chance(r, 0.3);
    return {
      id: `SVC-${101 + i}`,
      team: pick(r, TEAMS),
      tier,
      region,
      pii,
      encrypted: chance(r, 0.9),
      retries: chance(r, 0.82) ? pick(r, [0, 1, 2, 2, 3]) : pick(r, [3, 4, 5, 6, 7]),
      isPublic,
      auth: isPublic ? (chance(r, 0.78) ? "oauth" : pick(r, ["apikey", "apikey", "none"])) : pick(r, ["oauth", "apikey", "none"]),
      retention: chance(r, 0.85) ? pick(r, [30, 45, 60, 90]) : pick(r, [14, 21, 120, 180, 365, 400]),
      reviewed: chance(r, 0.9) ? month(2026, 1 + Math.floor(r() * 11)) : month(2025, 1 + Math.floor(r() * 12)),
    };
  });
  const violates = (s) =>
    (s.pii && !s.encrypted) ||
    s.retries > (s.tier === "batch" ? 6 : s.tier === "gold" ? 2 : 3) ||
    (s.isPublic && s.auth !== "oauth" && !(s.region === "ap" && s.auth === "apikey" && !s.pii)) ||
    s.retention < 30 ||
    s.retention > 365 ||
    (s.region === "eu" && s.pii && s.retention > 90) ||
    (s.reviewed < "2026-01" && s.team !== "ember");
  // Optionally, a transitive rule: relying on a non-compliant service is itself a violation. Judging one record
  // then needs facts about others, so no reading of part of the inventory can decide it.
  if (depends) {
    items.forEach((s, i) => {
      s.dependsOn = chance(r, 0.3) ? [...new Set([pick(r, items).id, ...(chance(r, 0.3) ? [pick(r, items).id] : [])])].filter((id) => id !== s.id) : [];
    });
  }
  const bad = new Set(items.filter(violates).map((s) => s.id));
  // Optionally, a cap decided over the whole inventory: which endpoints fall over it depends on every other
  // public endpoint of the same team and region.
  if (capacity) {
    const groups = new Map();
    for (const s of items) {
      if (s.isPublic) groups.set(`${s.team}/${s.region}`, [...(groups.get(`${s.team}/${s.region}`) ?? []), s]);
    }
    const number = (s) => Number(s.id.slice(4));
    for (const list of groups.values()) {
      list.sort((a, b) => (a.reviewed === b.reviewed ? number(a) - number(b) : a.reviewed < b.reviewed ? 1 : -1));
      for (const s of list.slice(2)) bad.add(s.id);
    }
  }
  if (depends) {
    for (let grew = true; grew; ) {
      grew = false;
      for (const s of items) {
        if (!bad.has(s.id) && s.dependsOn.some((id) => bad.has(id))) {
          bad.add(s.id);
          grew = true;
        }
      }
    }
  }
  const truth = items.filter((s) => bad.has(s.id)).map((s) => s.id);

  const memos = [
    "[Memo 2025-03-04] Data protection: every service that handles personal data (PII) must encrypt data at rest.",
    "[Memo 2025-04-11] Reliability: no service may configure more than 3 retries for a failed request.",
    "[Memo 2025-06-20] Access: every public endpoint must authenticate callers with OAuth.",
    "[Memo 2025-07-02] Logging: request logs must be kept for at least 30 days and for no more than 365 days.",
    "[Memo 2025-11-18] Reviews: from January 2026, a service whose last security review is older than 2026-01 is out of compliance.",
    "[Memo 2026-02-09] Amendment to the retry limit of April 2025: batch-tier services may configure up to 6 retries.",
    "[Memo 2026-03-15] Exception to the OAuth rule: public endpoints in the ap region may use API keys instead. Public endpoints with no authentication remain forbidden.",
    "[Memo 2026-05-06] Privacy tightening: eu services that handle PII must not keep logs longer than 90 days.",
    "[Memo 2026-06-23] Team ember is mid-migration: its services are exempt from the security-review rule until the end of 2026.",
    "[Memo 2026-08-30] The API-key exception for the ap region (March 2026) no longer applies to services that handle PII.",
    "[Memo 2026-09-12] Gold-tier services must not configure more than 2 retries.",
    "[Memo 2026-04-01] Housekeeping: service names should follow the SVC-number scheme. This memo changes no compliance rule.",
    "[Memo 2026-10-05] The quarterly architecture forum moves to Thursdays. No policy change.",
    ...(capacity
      ? ["[Memo 2026-10-12] Capacity: each team may run at most 2 public endpoints in each region. Of a team's public endpoints in one region, all but the 2 most recently reviewed are non-compliant (between equal review months, the lower service number counts as more recent)."]
      : []),
    ...(depends
      ? ["[Memo 2026-10-20] Supply chain: a service that depends, directly or through other services, on a non-compliant service is itself non-compliant."]
      : []),
  ];
  const line = (s) =>
    `${s.id} (team ${s.team}; ${s.tier} tier; region ${s.region}): ${s.pii ? "handles PII" : "no PII"}, ` +
    `${s.encrypted ? "encrypted at rest" : "not encrypted at rest"}; retries=${s.retries}; ` +
    `${s.isPublic ? "public" : "internal"} endpoint using ${s.auth === "none" ? "no authentication" : s.auth === "apikey" ? "API keys" : "OAuth"}; ` +
    `logs kept ${s.retention} days; last security review ${s.reviewed}` +
    `${s.dependsOn?.length ? `; depends on ${s.dependsOn.join(", ")}` : ""}.`;
  const prompt = [
    "Compliance audit. As of December 2026, list every service that violates at least one policy in force.",
    "Later memos amend earlier ones; apply the rules as they stand today.",
    "End your answer with a JSON object on its own line, exactly like {\"violations\": [\"SVC-101\"]}.",
    "",
    "## Policy memos (not in date order)",
    ...shuffle(r, memos),
    "",
    "## Service inventory",
    ...items.map(line),
  ].join("\n");

  return {
    id: `audit-${seed}`,
    family: "audit",
    prompt,
    truth,
    score(answer) {
      const reply = lastJsonWith(answer, "violations");
      const ids = Array.isArray(reply?.violations) ? [...new Set(reply.violations.map((v) => String(v).trim().toUpperCase()))] : [];
      const hit = ids.filter((id) => truth.includes(id)).length;
      const precision = ids.length ? hit / ids.length : 0;
      const recall = truth.length ? hit / truth.length : 1;
      const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
      return { score: f1, exact: f1 === 1 ? 1 : 0, precision, recall, parsed: Boolean(reply) };
    },
  };
}

// ── Logic puzzle: one solution, checkable constraint by constraint ────────────────────────────────────────

const POOLS = {
  name: ["Ana", "Bruno", "Carla", "Diego", "Elisa", "Fabio"],
  language: ["Rust", "Go", "Python", "Kotlin", "Elixir", "Zig"],
  city: ["Recife", "Porto", "Lyon", "Osaka", "Quito", "Tampere"],
  pet: ["cat", "dog", "parrot", "turtle", "ferret", "rabbit"],
  drink: ["coffee", "tea", "mate", "juice", "kombucha", "cocoa"],
};

/**
 * Counts solutions up to `limit`: each value takes a desk, values of one attribute take different desks, and
 * every clue narrows the other side's desks as soon as one side is placed (domains are bitmasks).
 */
function countSolutions(attrs, clues, limit) {
  const values = attrs.flat();
  const size = attrs[0].length;
  const index = new Map(values.map((v, i) => [v, i]));
  const group = attrs.flatMap((list, k) => list.map(() => k));
  const full = (1 << size) - 1;
  const domains = new Array(values.length).fill(full);
  const byVar = values.map(() => []);
  for (const c of clues) {
    if (c.type === "at") domains[index.get(c.a)] &= 1 << c.p;
    else {
      const a = index.get(c.a);
      const b = index.get(c.b);
      byVar[a].push({ other: b, type: c.type, self: "a" });
      byVar[b].push({ other: a, type: c.type, self: "b" });
    }
  }
  const allowed = (type, self, p) => {
    switch (type) {
      case "same": return 1 << p;
      case "differ": return full & ~(1 << p);
      case "immediatelyLeft": return self === "a" ? (1 << (p + 1)) & full : p > 0 ? 1 << (p - 1) : 0;
      case "left": return self === "a" ? full & ~((2 << p) - 1) : (1 << p) - 1;
      case "next": return ((1 << (p + 1)) | (p > 0 ? 1 << (p - 1) : 0)) & full;
      default: return full;
    }
  };
  const bits = (m) => { let n = 0; for (; m; m &= m - 1) n += 1; return n; };
  let count = 0;
  const search = (doms, placed) => {
    if (count >= limit) return;
    if (placed === values.length) { count += 1; return; }
    let v = -1;
    let best = 99;
    for (let i = 0; i < values.length; i += 1) {
      if (doms[i] >= 0) {
        const n = bits(doms[i]);
        if (n < best) { best = n; v = i; }
      }
    }
    for (let m = doms[v]; m; m &= m - 1) {
      const p = 31 - Math.clz32(m & -m);
      const next = doms.slice();
      next[v] = -1 - p; // placed markers are negative
      let ok = true;
      for (let i = 0; i < values.length && ok; i += 1) {
        if (i !== v && group[i] === group[v] && next[i] >= 0) {
          next[i] &= ~(1 << p);
          ok = next[i] !== 0;
        }
      }
      for (const edge of byVar[v]) {
        if (!ok) break;
        const mask = allowed(edge.type, edge.self, p);
        if (next[edge.other] >= 0) {
          next[edge.other] &= mask;
          ok = next[edge.other] !== 0;
        } else {
          ok = (mask & (1 << (-1 - next[edge.other]))) !== 0;
        }
      }
      if (ok) search(next, placed + 1);
      if (count >= limit) return;
    }
  };
  if (domains.every((d) => d !== 0)) search(domains, 0);
  return count;
}

export function puzzleTask(seed, { size = 5, attributes = 4 } = {}) {
  const r = rng(seed * 104729 + 3);
  const keys = Object.keys(POOLS).slice(0, attributes);
  const attrs = keys.map((k) => shuffle(r, POOLS[k]).slice(0, size));
  const solution = attrs.map((values) => shuffle(r, values));
  const pos = new Map(solution.flatMap((values) => values.map((v, i) => [v, i])));
  const attrOf = new Map(attrs.flatMap((values, k) => values.map((v) => [v, k])));
  const all = [...attrOf.keys()];

  const candidates = [];
  for (const a of all) {
    for (const b of all) {
      if (attrOf.get(a) === attrOf.get(b)) continue;
      const pa = pos.get(a);
      const pb = pos.get(b);
      if (pa === pb) candidates.push({ type: "same", a, b, w: 1 });
      else candidates.push({ type: "differ", a, b, w: 0.3 });
      if (pa === pb - 1) candidates.push({ type: "immediatelyLeft", a, b, w: 3 });
      if (pa < pb - 1) candidates.push({ type: "left", a, b, w: 1.5 });
      if (Math.abs(pa - pb) === 1) candidates.push({ type: "next", a, b, w: 2 });
    }
    if (chance(r, 0.15)) candidates.push({ type: "at", a, p: pos.get(a), w: 0.5 });
  }
  const ordered = candidates
    .map((c) => ({ c, key: -Math.log(r() + 1e-12) / c.w }))
    .sort((x, y) => x.key - y.key)
    .map((x) => x.c);
  const chosen = [];
  for (const clue of ordered) {
    chosen.push(clue);
    if (chosen.length >= 6 && countSolutions(attrs, chosen, 2) === 1) break;
  }
  for (let i = chosen.length - 1; i >= 0; i -= 1) {
    const without = chosen.filter((_, j) => j !== i);
    if (countSolutions(attrs, without, 2) === 1) chosen.splice(i, 1);
  }

  const noun = (v) => {
    const k = keys[attrOf.get(v)];
    if (k === "name") return v;
    if (k === "language") return `the ${v} developer`;
    if (k === "city") return `the person from ${v}`;
    return k === "pet" ? `the ${v} owner` : `the ${v} drinker`;
  };
  const say = (c) => {
    const A = noun(c.a);
    const B = c.b === undefined ? "" : noun(c.b);
    const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
    switch (c.type) {
      case "same": return `${cap(A)} is ${B}.`;
      case "differ": return `${cap(A)} is not ${B}.`;
      case "at": return `${cap(A)} sits at desk ${c.p + 1}.`;
      case "immediatelyLeft": return `${cap(A)} sits immediately left of ${B}.`;
      case "left": return `${cap(A)} sits somewhere left of ${B}.`;
      default: return `${cap(A)} sits next to ${B}.`;
    }
  };
  const prompt = [
    `Logic puzzle. ${size} developers sit in a row at desks 1 to ${size} (desk 1 is leftmost). Each has one value of each attribute below, and no value repeats.`,
    ...keys.map((k, i) => `${k}: ${attrs[i].join(", ")}`),
    "",
    "Clues:",
    ...shuffle(r, chosen).map((c, i) => `${i + 1}. ${say(c)}`),
    "",
    `Find the only arrangement. End your answer with a JSON object on its own line: {"desks": [{"desk": 1, ${keys.map((k) => `"${k}": "..."`).join(", ")}}, ...]}`,
  ].join("\n");

  return {
    id: `puzzle-${seed}`,
    family: "puzzle",
    prompt,
    truth: solution,
    clueCount: chosen.length,
    score(answer) {
      const reply = lastJsonWith(answer, "desks");
      const desks = Array.isArray(reply?.desks) ? reply.desks : [];
      let right = 0;
      for (let d = 0; d < size; d += 1) {
        const row = desks.find((x) => Number(x?.desk) === d + 1) ?? desks[d] ?? {};
        keys.forEach((k, i) => {
          if (String(row[k] ?? "").trim().toLowerCase() === solution[i][d].toLowerCase()) right += 1;
        });
      }
      const accuracy = right / (size * keys.length);
      return { score: accuracy, exact: accuracy === 1 ? 1 : 0, parsed: Boolean(reply) };
    },
  };
}

// ── Reconciliation: exact totals over many line items under exclusion rules ──────────────────────────────

const DEPARTMENTS = ["atlas", "boreal", "cinder", "delta"];
const RATES = { EUR: [1.08, 1.1, 1.07], BRL: [0.2, 0.18, 0.19], JPY: [0.0068, 0.0066, 0.0071] };

export function ledgerTask(seed, { items = 70 } = {}) {
  const r = rng(seed * 6151 + 29);
  const rows = [];
  for (let i = 0; i < items; i += 1) {
    const currency = pick(r, ["USD", "USD", "EUR", "BRL", "JPY"]);
    const scale = currency === "JPY" ? 150 : currency === "BRL" ? 5 : 1;
    const row = {
      id: `TX-${1000 + i}`,
      department: pick(r, DEPARTMENTS),
      currency,
      amount: Math.round((20 + r() * r() * 6000) * scale * 100) / 100,
      month: 1 + Math.floor(r() * 3),
      kind: chance(r, 0.12) ? "refund" : "expense",
      approved: chance(r, 0.8),
      duplicateOf: null,
    };
    if (i > 5 && chance(r, 0.08)) row.duplicateOf = rows[Math.floor(r() * rows.length)].id;
    rows.push(row);
  }
  const usd = (row) => row.amount * (row.currency === "USD" ? 1 : RATES[row.currency][row.month - 1]);
  const counted = (row) => !row.duplicateOf && !(row.kind === "expense" && usd(row) > 3000 && !row.approved);
  const totals = Object.fromEntries(DEPARTMENTS.map((d) => [d, 0]));
  for (const row of rows) {
    if (counted(row)) totals[row.department] += row.kind === "refund" ? -usd(row) : usd(row);
  }
  for (const d of DEPARTMENTS) totals[d] = Math.round(totals[d] * 100) / 100;
  const months = ["January", "February", "March"];
  const prompt = [
    "Reconciliation. Compute the net total in USD for each department for the first quarter.",
    "Rules:",
    "- Convert each line with the rate of its own month; do not round before summing.",
    `- Rates to USD: ${Object.entries(RATES).map(([c, list]) => list.map((v, i) => `${c} ${months[i]} ${v}`).join(", ")).join("; ")}.`,
    "- Refunds are subtracted.",
    "- A line marked as a duplicate is ignored.",
    "- An expense worth more than USD 3000 counts only if it is approved.",
    `Departments: ${DEPARTMENTS.join(", ")}.`,
    'End your answer with a JSON object on its own line, exactly like {"totals": {"atlas": 0.00, "boreal": 0.00, "cinder": 0.00, "delta": 0.00}}.',
    "",
    "## Lines",
    ...rows.map((row) =>
      `${row.id} ${row.department} ${months[row.month - 1]} ${row.kind} ${row.currency} ${row.amount.toFixed(2)} ` +
      `${row.approved ? "approved" : "not approved"}${row.duplicateOf ? ` (duplicate of ${row.duplicateOf})` : ""}`),
  ].join("\n");
  return {
    id: `ledger-${seed}`,
    family: "ledger",
    prompt,
    truth: totals,
    score(answer) {
      const reply = lastJsonWith(answer, "totals");
      const given = reply?.totals ?? {};
      const right = DEPARTMENTS.filter((d) => Math.abs(Number(given[d]) - totals[d]) < 0.011).length;
      return { score: right / DEPARTMENTS.length, exact: right === DEPARTMENTS.length ? 1 : 0, parsed: Boolean(reply) };
    },
  };
}

const gridText = (grid) => grid.map((row) => row.join(" ")).join("\n");

/** The grid below the line "Test n:" of an answer. */
function gridUnder(answer, n) {
  const at = answer.search(new RegExp(`Test\\s*${n}\\b`, "i"));
  const rows = [];
  for (const line of at < 0 ? [] : answer.slice(at).split("\n").slice(1)) {
    const cells = line.replace(/[`*|,[\]]/g, " ").trim();
    if (/^\d(\s*\d)*$/.test(cells)) rows.push((cells.includes(" ") ? cells.split(/\s+/) : [...cells]).map(Number));
    else if (rows.length > 0) break;
  }
  return rows;
}

/**
 * Hard induction puzzles from a clone of a public ARC dataset (https://github.com/arcprize/ARC-AGI-2, folder
 * data/evaluation): find the rule behind a few worked examples and apply it. `index` counts in a fixed shuffled order.
 */
export function arcTask(dir, index) {
  const names = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  const random = rng(20261224);
  for (let i = names.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [names[i], names[j]] = [names[j], names[i]];
  }
  const { train, test } = JSON.parse(readFileSync(join(dir, names[index]), "utf8"));
  const prompt = [
    "Each example shows an input grid and the output grid that one hidden rule makes from it. Digits are colours. Work out the rule and apply it to each test input.",
    ...train.map((p, i) => `Example ${i + 1} input:\n${gridText(p.input)}\n\nExample ${i + 1} output:\n${gridText(p.output)}`),
    ...test.map((p, i) => `Test ${i + 1} input:\n${gridText(p.input)}`),
    `Give the output grid for each test: a line "Test 1:" and below it the grid, one row per line, digits separated by single spaces${test.length > 1 ? "; then the same for the other tests" : ""}. Nothing after the last grid.`,
  ].join("\n\n");
  return {
    id: `arc-${names[index].slice(0, 8)}`,
    family: "arc",
    prompt,
    truth: test.map((p) => p.output),
    score(answer) {
      const solved = test.every((p, i) => JSON.stringify(gridUnder(answer, i + 1)) === JSON.stringify(p.output));
      return { score: solved ? 1 : 0, exact: solved ? 1 : 0 };
    },
  };
}

export function makeTasks(family, seeds, options = {}) {
  const make = family === "audit" ? auditTask : family === "ledger" ? ledgerTask : puzzleTask;
  return seeds.map((seed) => make(seed, options));
}
