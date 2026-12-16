import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const MARKER = "MC_E2E_WORKER_V1";

export function computeCheck(a, b) {
  return Number(a) * 3 + Number(b);
}

function parseArgs(argv) {
  const opts = {
    tickMs: 0,
    writePath: null,
    a: 4,
    b: 5,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--tick" && i + 1 < argv.length) {
      opts.tickMs = Math.max(0, Number.parseInt(argv[++i], 10) || 0);
    } else if (arg === "--write" && i + 1 < argv.length) {
      opts.writePath = argv[++i];
    } else if (arg === "--a" && i + 1 < argv.length) {
      opts.a = Number(argv[++i]);
    } else if (arg === "--b" && i + 1 < argv.length) {
      opts.b = Number(argv[++i]);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let stopRequested = false;

  const onSignal = (sig) => {
    stopRequested = true;
    console.log(`SIGNAL=${sig}`);
    process.exit(0);
  };
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT", () => onSignal("SIGINT"));

  const value = computeCheck(opts.a, opts.b);
  console.log(`MARKER=${MARKER} VALUE=${value} PID=${process.pid}`);

  if (opts.writePath) {
    writeFileSync(
      opts.writePath,
      JSON.stringify({ marker: MARKER, value, pid: process.pid, ts: Date.now() }, null, 2),
      "utf8",
    );
  }

  if (opts.tickMs > 0 && !stopRequested) {
    await new Promise((resolve) => setTimeout(resolve, opts.tickMs));
  }
}

const isEntry =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntry) {
  await main();
}
