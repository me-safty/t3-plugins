#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

import { buildCombinedFrontend } from "../cli/build.mjs";
import { packBundle } from "../cli/releases.mjs";
import {
  BASE_LAYER_NAME,
  ensureHome,
  loadBaseLayer,
  loadRegistryIndex,
  REGISTRY_DIR,
} from "../cli/setup.mjs";

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

const flags = parseArgs(process.argv.slice(2));
const targetTag = flags.tag;
const t3Repo = flags["t3-repo"] ? path.resolve(flags["t3-repo"]) : null;
const outDir = path.resolve(flags.out ?? "release-artifacts");
const homeDir = path.resolve(flags.home ?? path.join(outDir, ".tmp-home"));
const registryDir = path.resolve(flags.registry ?? REGISTRY_DIR);

if (!targetTag || !t3Repo) {
  process.stderr.write("Usage: node scripts/build-release.mjs --tag <v...> --t3-repo <path> [--out <dir>]\n");
  process.exit(1);
}

ensureHome(homeDir);
fs.mkdirSync(outDir, { recursive: true });

const baseLayer = loadBaseLayer(registryDir);
if (!baseLayer) {
  throw new Error(`Missing ${BASE_LAYER_NAME} in ${registryDir}`);
}

const plugins = loadRegistryIndex(registryDir).filter((p) => p.name !== BASE_LAYER_NAME);
const targets = [
  { key: "starter", asset: "starter.tar.gz", addOns: [] },
  ...plugins.map((plugin) => ({
    key: plugin.name,
    asset: `${plugin.name}.tar.gz`,
    addOns: [{ ...plugin, enabled: true, allowUnapproved: false }],
  })),
];

const manifest = {
  version: 1,
  t3Tag: targetTag,
  builtAt: new Date().toISOString(),
  baseLayer: { name: baseLayer.name, commit: baseLayer.commit },
  bundles: {},
};

for (const target of targets) {
  process.stdout.write(`Building ${target.key} for ${targetTag}...\n`);
  const built = buildCombinedFrontend({
    homeDir,
    t3Repo,
    targetTag,
    baseLayer,
    addOns: target.addOns,
    answers: [],
    registryDir,
  });
  if (!built.ok) {
    process.stderr.write(`Failed to build ${target.key}:\n${JSON.stringify(built, null, 2)}\n`);
    process.exit(1);
  }
  const archivePath = path.join(outDir, target.asset);
  packBundle({ distDir: built.outDir, outArchive: archivePath });
  manifest.bundles[target.key] = {
    asset: target.asset,
    addOns: target.addOns.map((a) => ({ name: a.name, commit: a.commit })),
  };
}

fs.writeFileSync(path.join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
fs.rmSync(homeDir, { recursive: true, force: true });
process.stdout.write(`Built ${Object.keys(manifest.bundles).length} bundles in ${outDir}\n`);
