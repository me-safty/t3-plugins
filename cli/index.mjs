#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

import {
  buildCombinedFrontend,
  detectInstalledT3Version,
  ensureLocalT3Repo,
} from "./build.mjs";
import { inspectAddOnSafety } from "./merge.mjs";
import {
  fetchLatestReleaseTag,
  packBundle,
  selfUpdateAppDir,
  syncRegistryFromGitHub,
  tryDownloadReleaseBundle,
} from "./releases.mjs";
import {
  BASE_LAYER_NAME,
  DEFAULT_REGISTRY_REPO,
  ensureHome,
  getHomeDir,
  getPaths,
  installSelfToAppDir,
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
  process.stdout.write(`t3-plugins — unofficial plugin manager for T3 Code custom frontends

Commands:
  init [--tag <tag>] [--registry-repo <owner/repo>] [--t3-repo <path>] [--releases-dir <dir>] [--json]
  self-update [--registry-repo <owner/repo>] [--json]
  sync-registry [--registry-repo <owner/repo>] [--json]
  update [<name>] [--no-sync] [--json]
  add <name> [--repo <url|path> --commit <sha> --base-tag <tag> --places <a,b> --allow-unapproved] [--off]
  remove <name>
  on <name>
  off <name>
  order <name1> <name2> ...
  set-t3-repo <path>
  check [<name>] [--json]
  resolve --kind <same-place|code-clash|build-failure> --addons <a,b> --answer <answer> [--place <p>] [--file <f>] [--patch <path>] [--note <text>]
  apply [--tag <tag>] [--t3-repo <path>] [--no-release] [--releases-dir <dir>] [--wait] [--keep-timeout-ms <ms>] [--dry-run] [--json]
  keep [--json]
  undo [--json]
  status [--json]
  pack --dist <dir> --out <file.tar.gz>
`);
}

async function resolveTargetTag(flags, registryRepo) {
  if (typeof flags.tag === "string") return flags.tag;
  const version = detectInstalledT3Version();
  if (version) return `v${version}`;
  if (flags["allow-latest-tag"]) {
    const latest = await fetchLatestReleaseTag(registryRepo);
    if (latest) return latest;
  }
  return null;
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const [command, ...rest] = positionals;
  const asJson = Boolean(flags.json);
  const homeDir = getHomeDir(typeof flags.home === "string" ? flags.home : undefined);
  const paths = ensureHome(homeDir);
  const registryDir =
    typeof flags.registry === "string"
      ? flags.registry
      : fs.existsSync(paths.appRegistryDir)
        ? paths.appRegistryDir
        : REGISTRY_DIR;

  if (!command || command === "help" || flags.help) {
    printHelp();
    return;
  }

  const setup = loadSetup(homeDir);
  const registryRepo =
    typeof flags["registry-repo"] === "string"
      ? flags["registry-repo"]
      : (setup.registryRepo ?? DEFAULT_REGISTRY_REPO);

  if (command === "init") {
    const appCliPath = installSelfToAppDir(homeDir);
    const activeRegistryDir =
      typeof flags.registry === "string" ? flags.registry : paths.appRegistryDir;

    if (!flags["no-sync"] && !flags["releases-dir"]) {
      await syncRegistryFromGitHub({ registryRepo, registryDir: activeRegistryDir }).catch(
        () => null,
      );
    }

    setup.cliPath = appCliPath;
    setup.registryRepo = registryRepo;
    if (typeof flags["t3-repo"] === "string") {
      setup.t3Repo = path.resolve(flags["t3-repo"]);
    }
    saveSetup(homeDir, setup);

    const detected = detectInstalledT3Version();
    const targetTag =
      typeof flags.tag === "string"
        ? flags.tag
        : detected
          ? `v${detected}`
          : await fetchLatestReleaseTag(registryRepo);

    if (!targetTag) {
      throw new Error(
        "Could not detect installed T3 Code version or latest release tag. Pass --tag v<version>.",
      );
    }

    const baseLayer = loadBaseLayer(activeRegistryDir);
    const enabled = setup.addOns.filter((item) => item.enabled && item.name !== BASE_LAYER_NAME);
    const releasesDir = typeof flags["releases-dir"] === "string" ? flags["releases-dir"] : null;
    let result = null;
    if (!flags["no-release"]) {
      result = await tryDownloadReleaseBundle({
        homeDir,
        targetTag,
        baseLayer,
        enabledAddOns: enabled,
        registryRepo,
        releasesDir,
      });
    }

    if (!result && !flags["no-build"]) {
      const t3Repo = ensureLocalT3Repo({
        homeDir,
        targetTag,
        configuredRepo: setup.t3Repo,
      });
      result = buildCombinedFrontend({
        homeDir,
        t3Repo,
        targetTag,
        baseLayer,
        addOns: enabled,
        answers: setup.answers,
        registryDir: activeRegistryDir,
        typecheckCmd: typeof flags["typecheck-cmd"] === "string" ? flags["typecheck-cmd"] : undefined,
        buildCmd: typeof flags["build-cmd"] === "string" ? flags["build-cmd"] : undefined,
      });
    }

    if (!result || !result.ok) {
      output(result ?? { ok: false, error: `No bundle available for ${targetTag}.` }, asJson);
      process.exitCode = 1;
      return;
    }

    swapBuild({
      homeDir,
      buildDir: result.outDir,
      buildId: result.buildId,
      baseLayer: result.baseLayer,
      addOns: result.applied ?? enabled,
      t3Tag: targetTag,
    });
    const kept = keepBuild({ homeDir });

    if (asJson) {
      output(
        {
          ok: true,
          source: result.source,
          t3Tag: targetTag,
          currentDir: paths.currentDir,
          cliPath: appCliPath,
          state: kept.state,
        },
        true,
      );
    } else {
      process.stdout.write(
        [
          `t3-plugins starter installed (${result.source}, ${targetTag}).`,
          "",
          "Next step (one time):",
          `  In T3 Code, open View -> Use Custom Frontend... and select:`,
          `  ${paths.currentDir}`,
          "",
          "Then open Settings -> Add-ons to browse and install plugins like Thread bar.",
        ].join("\n") + "\n",
      );
    }
    return;
  }

  if (command === "self-update") {
    const sourceDir = typeof flags["source-dir"] === "string" ? flags["source-dir"] : null;
    const res = await selfUpdateAppDir({ registryRepo, homeDir, sourceDir });
    if (res.ok) {
      setup.cliPath = res.cliPath;
      setup.registryRepo = registryRepo;
      saveSetup(homeDir, setup);
    }
    output({ ...res, registryRepo }, asJson);
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (command === "sync-registry") {
    const targetDir =
      typeof flags.registry === "string"
        ? flags.registry
        : fs.existsSync(paths.appRegistryDir)
          ? paths.appRegistryDir
          : REGISTRY_DIR;
    const res = await syncRegistryFromGitHub({ registryRepo, registryDir: targetDir });
    output({ ...res, registryRepo, registryDir: targetDir }, asJson);
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (command === "update") {
    const targetDir =
      typeof flags.registry === "string"
        ? flags.registry
        : fs.existsSync(paths.appRegistryDir)
          ? paths.appRegistryDir
          : REGISTRY_DIR;
    let cliUpdated = false;
    if (!flags["no-sync"] && typeof flags.registry !== "string") {
      const selfRes = await selfUpdateAppDir({ registryRepo, homeDir }).catch(() => null);
      if (selfRes?.ok) {
        cliUpdated = true;
        setup.cliPath = selfRes.cliPath;
        saveSetup(homeDir, setup);
      } else {
        await syncRegistryFromGitHub({ registryRepo, registryDir: targetDir }).catch(() => null);
      }
    }

    const filterName = rest[0] ?? null;
    if (filterName && filterName !== BASE_LAYER_NAME) {
      const exists = setup.addOns.some((item) => item.name === filterName);
      if (!exists) throw new Error(`Plugin "${filterName}" is not installed in setup.json`);
    }

    const updated = [];
    const unchanged = [];
    const warnings = [];
    const nextAddOns = [];

    for (const entry of setup.addOns) {
      if (filterName && entry.name !== filterName) {
        nextAddOns.push(entry);
        continue;
      }
      const reg = loadRegistryEntry(entry.name, targetDir);
      if (!reg) {
        unchanged.push({ name: entry.name, reason: "not-in-registry" });
        nextAddOns.push(entry);
        continue;
      }
      const regPlaces = Array.isArray(reg.places) ? reg.places : [];
      const changed =
        reg.commit !== entry.commit ||
        reg.baseTag !== entry.baseTag ||
        reg.repo !== entry.repo ||
        regPlaces.join(",") !== (entry.places ?? []).join(",");
      if (!changed) {
        unchanged.push({ name: entry.name, commit: entry.commit });
        nextAddOns.push(entry);
        continue;
      }
      const candidate = {
        ...entry,
        repo: reg.repo,
        commit: reg.commit,
        baseTag: reg.baseTag,
        places: regPlaces,
        allowUnapproved: false,
      };
      const safety = inspectAddOnSafety({
        addOn: candidate,
        homeDir,
        registryDir: targetDir,
        allowMissingCommit: Boolean(flags["skip-fetch"]),
      });
      if (!safety.ok) {
        output(safety, asJson);
        process.exitCode = 1;
        return;
      }
      warnings.push(...safety.warnings);
      updated.push({
        name: entry.name,
        fromCommit: entry.commit,
        toCommit: candidate.commit,
      });
      nextAddOns.push(candidate);
    }

    if (updated.length > 0) {
      setup.addOns = nextAddOns;
      saveSetup(homeDir, setup);
    }

    const state = loadState(homeDir);
    const latestBase = loadBaseLayer(targetDir);
    const baseLayerUpdate =
      latestBase && state.baseLayer && latestBase.commit !== state.baseLayer.commit
        ? {
            name: latestBase.name,
            fromCommit: state.baseLayer.commit,
            toCommit: latestBase.commit,
          }
        : null;

    output({ ok: true, cliUpdated, updated, unchanged, baseLayerUpdate, warnings }, asJson);
    return;
  }

  if (command === "pack") {
    const dist = typeof flags.dist === "string" ? flags.dist : rest[0];
    const out = typeof flags.out === "string" ? flags.out : rest[1];
    if (!dist || !out) throw new Error("Usage: t3-plugins pack --dist <dir> --out <file.tar.gz>");
    const archive = packBundle({ distDir: dist, outArchive: out });
    output({ ok: true, archive }, asJson);
    return;
  }

  if (command === "set-t3-repo") {
    const repoPath = rest[0];
    if (!repoPath) throw new Error("Usage: t3-plugins set-t3-repo <path>");
    setup.t3Repo = path.resolve(repoPath);
    saveSetup(homeDir, setup);
    output({ ok: true, t3Repo: setup.t3Repo }, asJson);
    return;
  }

  if (command === "add") {
    const name = rest[0];
    if (!name) throw new Error("Usage: t3-plugins add <name>");
    if (name === BASE_LAYER_NAME) {
      throw new Error(`${BASE_LAYER_NAME} is built in and always included automatically.`);
    }
    let reg = loadRegistryEntry(name, registryDir);
    if (!reg && !flags.repo && !flags["no-sync"]) {
      const syncTarget = fs.existsSync(paths.appRegistryDir) ? paths.appRegistryDir : registryDir;
      await syncRegistryFromGitHub({ registryRepo, registryDir: syncTarget }).catch(() => null);
      reg = loadRegistryEntry(name, syncTarget);
    }
    const repo = typeof flags.repo === "string" ? flags.repo : reg?.repo;
    const commit = typeof flags.commit === "string" ? flags.commit : reg?.commit;
    const baseTag = typeof flags["base-tag"] === "string" ? flags["base-tag"] : reg?.baseTag;
    const places =
      typeof flags.places === "string"
        ? flags.places.split(",").map((s) => s.trim()).filter(Boolean)
        : (reg?.places ?? []);
    if (!repo || !commit || !baseTag) {
      throw new Error(
        `Plugin "${name}" not found in registry or missing --repo / --commit / --base-tag.`,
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
    const safety = inspectAddOnSafety({
      addOn: entry,
      homeDir,
      registryDir,
      allowMissingCommit: Boolean(flags["skip-fetch"]),
    });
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
    if (!name) throw new Error("Usage: t3-plugins remove <name>");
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
    if (!name) throw new Error(`Usage: t3-plugins ${command} <name>`);
    if (name === BASE_LAYER_NAME) {
      throw new Error(`${BASE_LAYER_NAME} is built in and cannot be turned off.`);
    }
    const target = setup.addOns.find((item) => item.name === name);
    if (!target) throw new Error(`Plugin "${name}" is not in setup.json`);
    target.enabled = command === "on";
    saveSetup(homeDir, setup);
    output({ ok: true, name, enabled: target.enabled }, asJson);
    return;
  }

  if (command === "order") {
    if (rest.length === 0) throw new Error("Usage: t3-plugins order <name1> <name2> ...");
    const byName = new Map(setup.addOns.map((item) => [item.name, item]));
    const ordered = [];
    for (const name of rest) {
      const item = byName.get(name);
      if (!item) throw new Error(`Plugin "${name}" is not in setup.json`);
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
        "Usage: t3-plugins resolve --kind <same-place|code-clash|build-failure> --addons <a,b> --answer <ans>",
      );
    }
    const participants = addonNames.map((name) => {
      if (name.startsWith("t3:")) {
        return { name, commit: name.slice(3) };
      }
      const addOn = setup.addOns.find((item) => item.name === name);
      if (!addOn) throw new Error(`Plugin "${name}" is not in setup.json`);
      return { name: addOn.name, commit: addOn.commit };
    });
    let resolutionFile = null;
    if (typeof flags.patch === "string") {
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
    const targetTag = await resolveTargetTag(flags, registryRepo);
    if (!targetTag) {
      throw new Error("Could not detect installed T3 Code version. Pass --tag v<version>.");
    }
    const baseLayer = loadBaseLayer(registryDir);
    const enabled = setup.addOns.filter((item) => item.enabled && item.name !== BASE_LAYER_NAME);
    const releasesDir = typeof flags["releases-dir"] === "string" ? flags["releases-dir"] : null;

    let result = null;
    if (!flags["dry-run"] && !flags["no-release"] && !flags["build-cmd"]) {
      result = await tryDownloadReleaseBundle({
        homeDir,
        targetTag,
        baseLayer,
        enabledAddOns: enabled,
        registryRepo,
        releasesDir,
      });
    }

    if (!result) {
      const configuredRepo =
        typeof flags["t3-repo"] === "string" ? path.resolve(flags["t3-repo"]) : setup.t3Repo;
      const t3Repo = ensureLocalT3Repo({
        homeDir,
        targetTag,
        configuredRepo,
      });
      result = buildCombinedFrontend({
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
    }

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
    output({ ok: true, ...result, state, note: "Run `t3-plugins keep` within 30s or `t3-plugins undo`." }, asJson);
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
    const state = loadState(homeDir);
    const installedVersion = detectInstalledT3Version();
    output(
      {
        homeDir,
        currentDir: paths.currentDir,
        currentRealPath: fs.existsSync(paths.currentDir) ? fs.realpathSync(paths.currentDir) : null,
        cliPath: setup.cliPath,
        registryRepo,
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
