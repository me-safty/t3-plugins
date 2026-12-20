import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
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

  for (const rel of sourceFiles) {
    if (rel === "index.html") continue;
    const src = path.join(sourceDir, rel);
    const dst = path.join(currentDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }

  const tmpIndex = path.join(currentDir, `.index.html.${process.pid}.tmp`);
  fs.copyFileSync(indexPath, tmpIndex);
  fs.renameSync(tmpIndex, path.join(currentDir, "index.html"));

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
    callbackUrl: null,
    callbackToken: null,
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
    callbackUrl: null,
    callbackToken: null,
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
    callbackUrl: null,
    callbackToken: null,
  };
  saveState(homeDir, nextState);
  return { ok: true, state: nextState };
}

function readJsonBody(req, limitBytes = 4096) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error("Body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        resolve({});
      }
    });
    req.on("error", reject);
  });
}

async function startKeepCallbackServer({ homeDir, onDecision }) {
  const token = crypto.randomBytes(16).toString("hex");
  const server = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "content-type");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== "POST" || req.url !== "/decision") {
      res.writeHead(404);
      res.end();
      return;
    }
    const body = await readJsonBody(req).catch(() => ({}));
    if (typeof body.token !== "string" || body.token !== token) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Invalid token" }));
      return;
    }
    if (body.action !== "keep" && body.action !== "undo") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Unknown action" }));
      return;
    }
    const outcome = onDecision(body.action);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: outcome.ok, status: outcome.status }));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : null;
  if (!port) {
    server.close();
    return null;
  }
  const callbackUrl = `http://127.0.0.1:${port}/decision`;
  const current = loadState(homeDir);
  if (current.status === "pending-keep") {
    saveState(homeDir, { ...current, callbackUrl, callbackToken: token });
  }
  return {
    callbackUrl,
    token,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

export async function waitForKeepOrRollback({ homeDir, timeoutMs = 30_000, pollMs = 200 }) {
  let decided = null;
  let serverHandle = null;
  try {
    serverHandle = await startKeepCallbackServer({
      homeDir,
      onDecision: (action) => {
        if (decided) return decided;
        if (action === "keep") {
          const kept = keepBuild({ homeDir });
          decided = { ok: true, status: kept.state.status, state: kept.state };
        } else {
          const rolled = undoBuild({ homeDir, reason: "user-go-back" });
          decided = { ok: rolled.ok, status: "rolled-back", state: rolled.state, error: rolled.error };
        }
        return decided;
      },
    });
  } catch {
    // Fall back cleanly to file polling if localhost bind is unavailable.
    serverHandle = null;
  }

  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (decided) return decided;
      const state = loadState(homeDir);
      if (state.status === "undo-requested") {
        const rolled = undoBuild({ homeDir, reason: "user-go-back" });
        return { ok: rolled.ok, status: "rolled-back", state: rolled.state, error: rolled.error };
      }
      if (state.status !== "pending-keep") {
        if (state.callbackUrl || state.callbackToken) {
          const cleaned = { ...state, callbackUrl: null, callbackToken: null };
          saveState(homeDir, cleaned);
          return { ok: true, status: cleaned.status, state: cleaned };
        }
        return { ok: true, status: state.status, state };
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    if (decided) return decided;
    const latest = loadState(homeDir);
    if (latest.status === "undo-requested") {
      const rolled = undoBuild({ homeDir, reason: "user-go-back" });
      return { ok: rolled.ok, status: "rolled-back", state: rolled.state, error: rolled.error };
    }
    if (latest.status !== "pending-keep") {
      if (latest.callbackUrl || latest.callbackToken) {
        const cleaned = { ...latest, callbackUrl: null, callbackToken: null };
        saveState(homeDir, cleaned);
        return { ok: true, status: cleaned.status, state: cleaned };
      }
      return { ok: true, status: latest.status, state: latest };
    }
    const rolled = undoBuild({ homeDir, reason: "keep-timeout" });
    return { ok: rolled.ok, status: "rolled-back", state: rolled.state, error: rolled.error };
  } finally {
    if (serverHandle) await serverHandle.close();
  }
}
