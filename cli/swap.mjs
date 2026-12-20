import fs from "node:fs";
import path from "node:path";

import { getPaths, loadState, saveState } from "./setup.mjs";

function listRelativeFiles(rootDir, prefix = "") {
  if (!fs.existsSync(rootDir)) return [];
  const entries = fs.readdirSync(path.join(rootDir, prefix), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const rel = prefix ? path.join(prefix, entry.name) : entry.name;
    if (entry.isDirectory()) {
      files.push(...listRelativeFiles(rootDir, rel));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files;
}

function assertRealDirectory(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
    return;
  }
  const stat = fs.lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${dirPath} must be a real directory, not a symlink (T3 Code checks realPath).`);
  }
}

function copyDirectoryClean(srcDir, destDir) {
  const tmpDir = `${destDir}.${process.pid}.tmp`;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.cpSync(srcDir, tmpDir, { recursive: true });
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.renameSync(tmpDir, destDir);
}

/**
 * Copy sourceDir into destDir while preserving destDir's realPath/inode,
 * writing index.html LAST via atomic rename so T3 Code reloads only after
 * all companion assets are in place.
 */
export function syncIntoCurrentDir(sourceDir, currentDir) {
  assertRealDirectory(currentDir);
  const indexPath = path.join(sourceDir, "index.html");
  if (!fs.existsSync(indexPath)) {
    throw new Error(`Build folder ${sourceDir} does not contain index.html.`);
  }

  const sourceFiles = listRelativeFiles(sourceDir);
  const sourceSet = new Set(sourceFiles);

  // 1. Copy every file except index.html first.
  for (const rel of sourceFiles) {
    if (rel === "index.html") continue;
    const src = path.join(sourceDir, rel);
    const dst = path.join(currentDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }

  // 2. Replace index.html last, atomically within currentDir.
  const tmpIndex = path.join(currentDir, `.index.html.${process.pid}.tmp`);
  fs.copyFileSync(indexPath, tmpIndex);
  fs.renameSync(tmpIndex, path.join(currentDir, "index.html"));

  // 3. Remove stale files no longer in sourceDir.
  for (const rel of listRelativeFiles(currentDir)) {
    if (sourceSet.has(rel)) continue;
    fs.rmSync(path.join(currentDir, rel), { force: true });
  }
}

export function swapBuild({
  homeDir,
  buildDir,
  buildId,
  baseLayer = null,
  addOns,
  t3Tag,
  keepTimeoutMs = 30_000,
}) {
  const paths = getPaths(homeDir);
  assertRealDirectory(paths.currentDir);

  const prevState = loadState(homeDir);
  const hadCurrent = fs.existsSync(path.join(paths.currentDir, "index.html"));
  if (hadCurrent) {
    copyDirectoryClean(paths.currentDir, paths.previousDir);
  }

  syncIntoCurrentDir(buildDir, paths.currentDir);

  const appliedAt = Date.now();
  const nextState = {
    status: "pending-keep",
    buildId,
    previousBuildId: hadCurrent ? prevState.buildId : null,
    previousBaseLayer: hadCurrent ? (prevState.baseLayer ?? null) : null,
    previousAddOns: hadCurrent ? (prevState.addOns ?? []) : [],
    hasPrevious: hadCurrent,
    t3Tag,
    baseLayer: baseLayer ? { name: baseLayer.name, commit: baseLayer.commit } : null,
    addOns: addOns.map((a) => ({ name: a.name, commit: a.commit })),
    appliedAt,
    expiresAt: appliedAt + keepTimeoutMs,
  };
  saveState(homeDir, nextState);
  return nextState;
}

export function keepBuild({ homeDir }) {
  const state = loadState(homeDir);
  if (state.status !== "pending-keep") {
    return { ok: true, changed: false, state };
  }
  const nextState = {
    ...state,
    status: "kept",
    keptAt: Date.now(),
    expiresAt: null,
  };
  saveState(homeDir, nextState);
  return { ok: true, changed: true, state: nextState };
}

export function undoBuild({ homeDir, reason = "manual-undo" }) {
  const paths = getPaths(homeDir);
  const state = loadState(homeDir);
  if (!fs.existsSync(path.join(paths.previousDir, "index.html"))) {
    return { ok: false, error: "No previous build to restore." };
  }
  assertRealDirectory(paths.currentDir);
  syncIntoCurrentDir(paths.previousDir, paths.currentDir);
  const nextState = {
    ...state,
    status: "rolled-back",
    buildId: state.previousBuildId ?? null,
    baseLayer: state.previousBaseLayer ?? null,
    addOns: state.previousAddOns ?? [],
    rolledBackAt: Date.now(),
    rollbackReason: reason,
    expiresAt: null,
  };
  saveState(homeDir, nextState);
  return { ok: true, state: nextState };
}

export async function waitForKeepOrRollback({ homeDir, timeoutMs = 30_000, pollMs = 200 }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = loadState(homeDir);
    if (state.status === "undo-requested") {
      const rolled = undoBuild({ homeDir, reason: "user-go-back" });
      return { ok: rolled.ok, status: "rolled-back", state: rolled.state, error: rolled.error };
    }
    if (state.status !== "pending-keep") {
      return { ok: true, status: state.status, state };
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  const latest = loadState(homeDir);
  if (latest.status === "undo-requested") {
    const rolled = undoBuild({ homeDir, reason: "user-go-back" });
    return { ok: rolled.ok, status: "rolled-back", state: rolled.state, error: rolled.error };
  }
  if (latest.status !== "pending-keep") {
    return { ok: true, status: latest.status, state: latest };
  }
  const rolled = undoBuild({ homeDir, reason: "keep-timeout" });
  return { ok: rolled.ok, status: "rolled-back", state: rolled.state, error: rolled.error };
}
