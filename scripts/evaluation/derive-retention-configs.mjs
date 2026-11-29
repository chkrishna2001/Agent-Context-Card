// Derive retention-policy comparison configs from generated SWE-bench configs.
//
// Each derived config keeps the source instance's turns, workspace, and
// benchmark metadata unchanged and replaces the model and variants: no
// pruning (baseline), OpenClaw-style pruning, the age-only rule, and the
// card. The model is declared in an isolated Pi agent directory so the run
// does not depend on the machine's global models.json; the API key is read
// from the AIR_API_KEY environment variable at run time, never stored here.
//
// Usage:
//   node scripts/evaluation/derive-retention-configs.mjs \
//     --manifest evaluation/benchmarks/generated/manifest.json \
//     --ids sympy__sympy-15976,sphinx-doc__sphinx-8593 \
//     --output evaluation/benchmarks/retention [--base-url <url>]

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

export const RETENTION_PROVIDER = "air";
export const RETENTION_MODEL_ID = "router-glm-4-7";
export const RETENTION_CONTEXT_WINDOW = 131_072;
const ARM = "scripts/evaluation/arms/openclaw-pruning.ts";

export const RETENTION_VARIANTS = [
  { name: "baseline", extension: false, sessionMode: "continue" },
  {
    name: "openclaw",
    extensionPath: ARM,
    extensionFlags: { "openclaw-pruning-mode": "openclaw" },
    sessionMode: "continue",
  },
  {
    name: "age-only",
    extensionPath: ARM,
    extensionFlags: { "openclaw-pruning-mode": "age-only" },
    sessionMode: "continue",
  },
  { name: "card", extension: true, sessionMode: "continue" },
];

export const PASSIVE_VARIANTS = [
  { name: "baseline", extension: false, sessionMode: "continue" },
  {
    name: "card-passive",
    extension: true,
    extensionFlags: { "context-card-steering": "off" },
    sessionMode: "continue",
  },
];

const ARM_SETS = {
  retention: {
    variants: RETENTION_VARIANTS,
    label: "retention policies",
    candidate: "card",
  },
  passive: {
    variants: PASSIVE_VARIANTS,
    label: "passive card",
    candidate: "card-passive",
  },
};

// The public URL goes through a Cloudflare Tunnel, which aborts any request
// whose origin takes over 100 s to answer (524). Runs use host-proxy.mjs on
// localhost, which reaches the same router over the LAN.
export const RETENTION_BASE_URL = "http://127.0.0.1:8787/v1";

export function deriveRetentionConfig(
  source,
  baseUrl = RETENTION_BASE_URL,
  arms = "retention",
) {
  const armSet = ARM_SETS[arms];
  if (!armSet) throw new Error(`Unknown arm set: ${arms}`);
  return {
    ...source,
    name: `${source.name} (${armSet.label})`,
    model: `${RETENTION_PROVIDER}/${RETENTION_MODEL_ID}`,
    contextWindow: RETENTION_CONTEXT_WINDOW,
    agentFiles: {
      "models.json": {
        providers: {
          [RETENTION_PROVIDER]: {
            api: "openai-completions",
            baseUrl,
            apiKey: "$AIR_API_KEY",
            authHeader: true,
            models: [
              {
                id: RETENTION_MODEL_ID,
                name: "GLM-4.7 Flash via router",
                reasoning: false,
                input: ["text"],
                contextWindow: RETENTION_CONTEXT_WINDOW,
                maxTokens: 8192,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              },
            ],
          },
        },
      },
    },
    variants: armSet.variants,
    comparison: { baseline: "baseline", candidate: armSet.candidate },
  };
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 2)
    result[argv[index].replace(/^--/, "")] = argv[index + 1];
  return result;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.manifest || !args.ids || !args.output)
    throw new Error(
      "Usage: derive-retention-configs.mjs --manifest <file> --ids <a,b,...> --output <dir>",
    );
  const manifest = JSON.parse(await readFile(args.manifest, "utf8"));
  const ids = args.ids.split(",").map((id) => id.trim());
  await mkdir(args.output, { recursive: true });
  const derived = [];
  for (const id of ids) {
    const entry = manifest.find((candidate) => candidate.id === id);
    if (!entry) throw new Error(`Instance not in manifest: ${id}`);
    const source = JSON.parse(await readFile(entry.configPath, "utf8"));
    const configPath = path.posix.join(
      args.output.replaceAll("\\", "/"),
      `${id}.json`,
    );
    await writeFile(
      configPath,
      `${JSON.stringify(deriveRetentionConfig(source, args["base-url"] ?? RETENTION_BASE_URL, args.arms ?? "retention"), null, 2)}\n`,
    );
    derived.push({ ...entry, configPath });
  }
  await writeFile(
    path.join(args.output, "manifest.json"),
    `${JSON.stringify(derived, null, 2)}\n`,
  );
  process.stdout.write(`${derived.length} configs written to ${args.output}\n`);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]).endsWith("derive-retention-configs.mjs")
)
  await main();
