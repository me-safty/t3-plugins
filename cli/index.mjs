#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

import { buildCombinedFrontend, detectInstalledT3Version } from "./build.mjs";
import { inspectAddOnSafety } from "./merge.mjs";
import {
  BASE_LAYER_NAME,
  ensureHome,
  getHomeDir,
  getPaths,
  loadBaseLayer,
  loadRegistryEntry,
  loadSetup,
  loadState,
  REGISTRY_DIR,
  saveSetup,
  upsertSavedAnswer,
} from "./setup.mjs";
import { keepBuild, swapBuild, undoBuild, waitForKeepOrRollback } from "./swap.mjs";

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    if (eq !== -1) {
      flags[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { positionals, flags };
}

function output(payload, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  if (typeof payload === "string") {
    process.stdout.write(`${payload}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

function printHelp() {
  process.stdout.write(`t3-frontends — unofficial helper for T3 Code custom frontends

Commands:
  add <name> [--repo <url|path> --commit <sha> --base-tag <tag> --places <a,b> --allow-unapproved] [--off]
  remove <name>
  on <name>
  off <name>
  order <name1> <name2> ...
  set-t3-repo <path>
  check [<name>] [--json]
  resolve --kind <same-place|code-clash|build-failure> --addons <a,b> --answer <answer> [--place <p>] [--file <f>] [--patch <path>] [--note <text>]
  apply [--tag <tag>] [--t3-repo <path>] [--wait] [--no-timer] [--keep-timeout-ms <ms>] [--dry-run] [--json]
  keep [--json]
  undo [--json]
  status [--json]
`);
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const [command, ...rest] = positionals;
  const asJson = Boolean(flags.json);
  const homeDir = getHomeDir(typeof flags.home === "string" ? flags.home : undefined);
  const registryDir = typeof flags.registry === "string" ? flags.registry : REGISTRY_DIR;

  if (!command || command === "help" || flags.help) {
    printHelp();
    return;
  }

  ensureHome(homeDir);
  const setup = loadSetup(homeDir);

  if (command === "set-t3-repo") {
    const repoPath = rest[0];
    if (!repoPath) throw new Error("Usage: t3-frontends set-t3-repo <path>");
    setup.t3Repo = path.resolve(repoPath);
    saveSetup(homeDir, setup);
    output({ ok: true, t3Repo: setup.t3Repo }, asJson);
    return;
  }

  if (command === "add") {
    const name = rest[0];
    if (!name) throw new Error("Usage: t3-frontends add <name>");
    if (name === BASE_LAYER_NAME) {
      throw new Error(`${BASE_LAYER_NAME} is built in and always included automatically.`);
    }
    const reg = loadRegistryEntry(name, registryDir);
    const repo = typeof flags.repo === "string" ? flags.repo : reg?.repo;
    const commit = typeof flags.commit === "string" ? flags.commit : reg?.commit;
    const baseTag = typeof flags["base-tag"] === "string" ? flags["base-tag"] : reg?.baseTag;
    const places =
      typeof flags.places === "string"
        ? flags.places.split(",").map((s) => s.trim()).filter(Boolean)
        : (reg?.places ?? []);
    if (!repo || !commit || !baseTag) {
      throw new Error(
        `Add-on "${name}" not found in registry or missing --repo / --commit / --base-tag.`,
      );
    }
    const entry = {
      name,
      repo,
      commit,
      baseTag,
      places,
      enabled: !flags.off,
      allowUnapproved: Boolean(flags["allow-unapproved"]),
    };
    const safety = inspectAddOnSafety({ addOn: entry, homeDir, registryDir });
    if (!safety.ok) {
      output(safety, asJson);
      process.exitCode = 1;
      return;
    }
    const existingIndex = setup.addOns.findIndex((item) => item.name === name);
    if (existingIndex >= 0) {
      setup.addOns[existingIndex] = entry;
    } else {
      setup.addOns.push(entry);
    }
    saveSetup(homeDir, setup);
    output({ ok: true, added: entry, warnings: safety.warnings }, asJson);
    return;
  }

  if (command === "remove") {
    const name = rest[0];
    if (!name) throw new Error("Usage: t3-frontends remove <name>");
    if (name === BASE_LAYER_NAME) {
      throw new Error(`${BASE_LAYER_NAME} is built in and cannot be removed.`);
    }
    setup.addOns = setup.addOns.filter((item) => item.name !== name);
    saveSetup(homeDir, setup);
    output({ ok: true, removed: name }, asJson);
    return;
  }

  if (command === "on" || command === "off") {
    const name = rest[0];
    if (!name) throw new Error(`Usage: t3-frontends ${command} <name>`);
    if (name === BASE_LAYER_NAME) {
      throw new Error(`${BASE_LAYER_NAME} is built in and cannot be turned off.`);
    }
    const target = setup.addOns.find((item) => item.name === name);
    if (!target) throw new Error(`Add-on "${name}" is not in setup.json`);
    target.enabled = command === "on";
    saveSetup(homeDir, setup);
    output({ ok: true, name, enabled: target.enabled }, asJson);
    return;
  }

  if (command === "order") {
    if (rest.length === 0) throw new Error("Usage: t3-frontends order <name1> <name2> ...");
    const byName = new Map(setup.addOns.map((item) => [item.name, item]));
    const ordered = [];
    for (const name of rest) {
      const item = byName.get(name);
      if (!item) throw new Error(`Add-on "${name}" is not in setup.json`);
      ordered.push(item);
      byName.delete(name);
    }
    ordered.push(...byName.values());
    setup.addOns = ordered;
    saveSetup(homeDir, setup);
    output({ ok: true, order: setup.addOns.map((item) => item.name) }, asJson);
    return;
  }

  if (command === "check") {
    const baseLayer = loadBaseLayer(registryDir);
    const allEntries = [
      ...(baseLayer ? [baseLayer] : []),
      ...setup.addOns.filter((a) => a.name !== BASE_LAYER_NAME),
    ];
    const names = rest.length > 0 ? rest : allEntries.map((a) => a.name);
    const results = names.map((name) => {
      const addOn = allEntries.find((a) => a.name === name);
      if (!addOn) return { name, ok: false, error: "not installed" };
      const res = inspectAddOnSafety({ addOn, homeDir, registryDir });
      return { name, ok: res.ok, kind: res.kind ?? null, error: res.error ?? null, warnings: res.warnings };
    });
    const ok = results.every((r) => r.ok);
    output({ ok, results }, asJson);
    if (!ok) process.exitCode = 1;
    return;
  }

  if (command === "resolve") {
    const kind = typeof flags.kind === "string" ? flags.kind : null;
    const addonNames = typeof flags.addons === "string" ? flags.addons.split(",").map((s) => s.trim()) : [];
    const answer = typeof flags.answer === "string" ? flags.answer : null;
    if (!kind || addonNames.length === 0 || !answer) {
      throw new Error(
        "Usage: t3-frontends resolve --kind <same-place|code-clash|build-failure> --addons <a,b> --answer <ans>",
      );
    }
    const participants = addonNames.map((name) => {
      if (name.startsWith("t3:")) {
        return { name, commit: name.slice(3) };
      }
      const addOn = setup.addOns.find((item) => item.name === name);
      if (!addOn) throw new Error(`Add-on "${name}" is not in setup.json`);
      return { name: addOn.name, commit: addOn.commit };
    });
    let resolutionFile = null;
    if (typeof flags.patch === "string") {
      const paths = getPaths(homeDir);
      const id = `${kind}-${Date.now()}.resolved`;
      resolutionFile = path.join(paths.resolutionsDir, id);
      fs.copyFileSync(path.resolve(flags.patch), resolutionFile);
    }
    const nextSetup = upsertSavedAnswer(setup, {
      kind,
      participants,
      place: typeof flags.place === "string" ? flags.place : null,
      file: typeof flags.file === "string" ? flags.file : null,
      answer,
      resolutionFile,
      note: typeof flags.note === "string" ? flags.note : null,
    });
    saveSetup(homeDir, nextSetup);
    output({ ok: true, saved: nextSetup.answers.at(-1) }, asJson);
    return;
  }

  if (command === "apply") {
    const version = detectInstalledT3Version();
    const targetTag =
      typeof flags.tag === "string"
        ? flags.tag
        : version
          ? `v${version}`
          : null;
    if (!targetTag) {
      throw new Error("Could not detect installed T3 Code version. Pass --tag v<version>.");
    }
    const t3Repo = typeof flags["t3-repo"] === "string" ? path.resolve(flags["t3-repo"]) : setup.t3Repo;
    if (!t3Repo) {
      throw new Error("T3 Code source repo not configured. Run `t3-frontends set-t3-repo <path>` or pass --t3-repo.");
    }
    const baseLayer = loadBaseLayer(registryDir);
    const enabled = setup.addOns.filter((item) => item.enabled && item.name !== BASE_LAYER_NAME);
    const result = buildCombinedFrontend({
      homeDir,
      t3Repo,
      targetTag,
      baseLayer,
      addOns: enabled,
      answers: setup.answers,
      registryDir,
      dryRun: Boolean(flags["dry-run"]),
      typecheckCmd: typeof flags["typecheck-cmd"] === "string" ? flags["typecheck-cmd"] : undefined,
      buildCmd: typeof flags["build-cmd"] === "string" ? flags["build-cmd"] : undefined,
    });
    if (!result.ok) {
      output(result, asJson);
      process.exitCode = 1;
      return;
    }
    if (flags["dry-run"]) {
      output(result, asJson);
      return;
    }
    const keepTimeoutMs =
      typeof flags["keep-timeout-ms"] === "string" ? Number(flags["keep-timeout-ms"]) : 30_000;
    const state = swapBuild({
      homeDir,
      buildDir: result.outDir,
      buildId: result.buildId,
      baseLayer: result.baseLayer,
      addOns: result.applied,
      t3Tag: targetTag,
      keepTimeoutMs,
    });
    if (flags.wait) {
      const outcome = await waitForKeepOrRollback({ homeDir, timeoutMs: keepTimeoutMs });
      output({ ok: outcome.ok, ...result, keepStatus: outcome.status, state: outcome.state }, asJson);
      if (outcome.status === "rolled-back") process.exitCode = 2;
      return;
    }
    output({ ok: true, ...result, state, note: "Run `t3-frontends keep` within 30s or `t3-frontends undo`." }, asJson);
    return;
  }

  if (command === "keep") {
    const res = keepBuild({ homeDir });
    output(res, asJson);
    return;
  }

  if (command === "undo") {
    const res = undoBuild({ homeDir });
    output(res, asJson);
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (command === "status") {
    const paths = getPaths(homeDir);
    const state = loadState(homeDir);
    const installedVersion = detectInstalledT3Version();
    output(
      {
        homeDir,
        currentDir: paths.currentDir,
        currentRealPath: fs.existsSync(paths.currentDir) ? fs.realpathSync(paths.currentDir) : null,
        installedVersion,
        t3Repo: setup.t3Repo,
        addOns: setup.addOns,
        savedAnswers: setup.answers.length,
        state,
      },
      asJson,
    );
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
