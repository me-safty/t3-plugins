import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { revParse, runGit } from "./git.mjs";
import { applyAddOnsToWorktree } from "./merge.mjs";
import { DEFAULT_UPSTREAM_T3_REPO, getPaths } from "./setup.mjs";

function readPackageVersion(pkgPath) {
  if (!fs.existsSync(pkgPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return typeof parsed?.version === "string" && parsed.version.trim()
      ? parsed.version.trim()
      : null;
  } catch {
    return null;
  }
}

export function detectInstalledT3Version() {
  if (process.platform === "darwin") {
    for (const app of [
      "/Applications/T3 Code (Nightly).app/Contents/Info.plist",
      "/Applications/T3 Code.app/Contents/Info.plist",
    ]) {
      if (!fs.existsSync(app)) continue;
      const res = spawnSync("defaults", ["read", app, "CFBundleShortVersionString"], {
        encoding: "utf8",
      });
      if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
    }
  } else if (process.platform === "linux") {
    for (const pkg of [
      "/opt/T3 Code (Nightly)/resources/app/package.json",
      "/opt/T3 Code/resources/app/package.json",
      "/opt/t3-code/resources/app/package.json",
      path.join(os.homedir(), ".local/share/t3-code/resources/app/package.json"),
    ]) {
      const version = readPackageVersion(pkg);
      if (version) return version;
    }
    for (const pkgName of ["t3-code-nightly", "t3-code"]) {
      const res = spawnSync("dpkg-query", ["-W", "-f=${Version}", pkgName], {
        encoding: "utf8",
      });
      if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
    }
  } else if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      for (const dir of ["T3 Code (Nightly)", "T3 Code", "t3-code"]) {
        const version = readPackageVersion(
          path.join(localAppData, "Programs", dir, "resources", "app", "package.json"),
        );
        if (version) return version;
      }
    }
  }
  return null;
}

export function ensureLocalT3Repo({
  homeDir,
  targetTag,
  configuredRepo = null,
  upstreamUrl = DEFAULT_UPSTREAM_T3_REPO,
}) {
  if (configuredRepo && fs.existsSync(configuredRepo)) {
    if (!revParse(configuredRepo, `refs/tags/${targetTag}`) && !revParse(configuredRepo, targetTag)) {
      const remotes = runGit(["remote"], { cwd: configuredRepo, allowFail: true }).stdout
        .split(/\r?\n/)
        .map((r) => r.trim())
        .filter(Boolean);
      const remote = remotes.includes("upstream") ? "upstream" : remotes[0];
      if (remote) {
        runGit(["fetch", "--depth=1", remote, "tag", targetTag], {
          cwd: configuredRepo,
          allowFail: true,
        });
      }
    }
    return configuredRepo;
  }

  const paths = getPaths(homeDir);
  const cacheRepo = paths.t3CacheDir;
  if (!fs.existsSync(path.join(cacheRepo, ".git"))) {
    fs.mkdirSync(path.dirname(cacheRepo), { recursive: true });
    runGit([
      "clone",
      "--filter=blob:none",
      "--depth=1",
      "--branch",
      targetTag,
      upstreamUrl,
      cacheRepo,
    ]);
  } else if (!revParse(cacheRepo, `refs/tags/${targetTag}`) && !revParse(cacheRepo, targetTag)) {
    runGit(["fetch", "--depth=1", "origin", "tag", targetTag], { cwd: cacheRepo });
    runGit(["checkout", "--force", targetTag], { cwd: cacheRepo });
  }

  if (!fs.existsSync(path.join(cacheRepo, "apps", "web", "node_modules"))) {
    const install = runShellStep({
      cmd: "pnpm install --filter @t3tools/web... --frozen-lockfile",
      cwd: cacheRepo,
    });
    if (!install.ok) {
      throw new Error(`Failed to install @t3tools/web dependencies in ${cacheRepo}:\n${install.output}`);
    }
  }
  return cacheRepo;
}

function linkNodeModules(sourceRepo, worktreeDir) {
  const packagesDir = path.join(sourceRepo, "packages");
  const packageLinks = fs.existsSync(packagesDir)
    ? fs
        .readdirSync(packagesDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join("packages", entry.name, "node_modules"))
    : [];
  const candidates = ["node_modules", path.join("apps", "web", "node_modules"), ...packageLinks];
  for (const rel of candidates) {
    const src = path.join(sourceRepo, rel);
    const dst = path.join(worktreeDir, rel);
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.symlinkSync(src, dst);
  }
}

function checkLockfileMatches(t3Repo, worktreeDir) {
  const repoLock = path.join(t3Repo, "pnpm-lock.yaml");
  const wtLock = path.join(worktreeDir, "pnpm-lock.yaml");
  if (!fs.existsSync(repoLock) || !fs.existsSync(wtLock)) return { ok: true };
  if (fs.readFileSync(repoLock).equals(fs.readFileSync(wtLock))) return { ok: true };
  return {
    ok: false,
    phase: "dependencies",
    output:
      "pnpm-lock.yaml changed between your t3Repo checkout and the target T3 Code tag. Check out the target tag and run pnpm install --filter @t3tools/web... first.",
  };
}

function runShellStep({ cmd, cwd, env, timeoutMs = 10 * 60 * 1000 }) {
  const res = spawnSync("/bin/sh", ["-c", cmd], {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 20 * 1024 * 1024,
  });
  return {
    ok: res.status === 0,
    status: res.status,
    output: `${res.stdout ?? ""}${res.stderr ?? ""}`.slice(-8000),
  };
}

function createTempWorktree(t3Repo, targetTag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3p-wt-"));
  const worktreeDir = path.join(dir, "src");
  const tagRef = revParse(t3Repo, `refs/tags/${targetTag}`) ?? revParse(t3Repo, targetTag);
  if (!tagRef) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(`Tag ${targetTag} does not exist in ${t3Repo}.`);
  }
  runGit(["worktree", "add", "--detach", worktreeDir, tagRef], { cwd: t3Repo });
  return { wrapperDir: dir, worktreeDir, tagRef };
}

function removeTempWorktree(t3Repo, wrapperDir, worktreeDir) {
  runGit(["worktree", "remove", "--force", worktreeDir], { cwd: t3Repo, allowFail: true });
  fs.rmSync(wrapperDir, { recursive: true, force: true });
}

function runBuildPipeline({ worktreeDir, t3Repo, outDir, typecheckCmd, buildCmd }) {
  const heavy = path.join(os.homedir(), ".agents", "bin", "heavy");
  const skipHeavy = Boolean(process.env.T3_PLUGINS_NO_HEAVY || process.env.T3_FRONTENDS_NO_HEAVY);
  const useHeavy = fs.existsSync(heavy) && !skipHeavy;
  const wrap = (cmd) => (useHeavy ? `"${heavy}" -- ${cmd}` : cmd);

  if (!buildCmd) {
    const lock = checkLockfileMatches(t3Repo, worktreeDir);
    if (!lock.ok) return lock;
  }

  linkNodeModules(t3Repo, worktreeDir);

  const webDir = path.join(worktreeDir, "apps", "web");
  const stepEnv = { T3P_OUT_DIR: outDir, T3F_OUT_DIR: outDir };

  if (typecheckCmd !== "skip") {
    const tc =
      typecheckCmd ??
      wrap(`../../node_modules/.bin/effect-tsgo tsc --noEmit -p tsconfig.json`);
    const tcRes = runShellStep({
      cmd: tc,
      cwd: typecheckCmd ? worktreeDir : webDir,
      env: stepEnv,
    });
    if (!tcRes.ok) {
      return { ok: false, phase: "typecheck", output: tcRes.output };
    }
  }

  fs.mkdirSync(outDir, { recursive: true });
  const build =
    buildCmd ??
    wrap(`node_modules/.bin/vp build --outDir "${outDir}"`);
  const buildRes = runShellStep({
    cmd: build,
    cwd: buildCmd ? worktreeDir : webDir,
    env: stepEnv,
  });
  if (!buildRes.ok) {
    return { ok: false, phase: "build", output: buildRes.output };
  }
  if (!fs.existsSync(path.join(outDir, "index.html"))) {
    return {
      ok: false,
      phase: "build",
      output: `Build finished without creating ${path.join(outDir, "index.html")}`,
    };
  }
  return { ok: true, outDir };
}

export function buildCombinedFrontend({
  homeDir,
  t3Repo,
  targetTag,
  baseLayer = null,
  addOns,
  answers,
  registryDir,
  dryRun = false,
  typecheckCmd,
  buildCmd,
}) {
  const paths = getPaths(homeDir);
  const buildId = `${targetTag}-${Date.now()}`;
  const outDir = path.join(paths.buildsDir, buildId);
  const withBase = (subset) => (baseLayer ? [baseLayer, ...subset] : subset);

  const attempt = (subset, { cleanupOutDir = false } = {}) => {
    const { wrapperDir, worktreeDir } = createTempWorktree(t3Repo, targetTag);
    try {
      const merge = applyAddOnsToWorktree({
        worktreeDir,
        targetTag,
        addOns: withBase(subset),
        answers,
        homeDir,
        registryDir,
      });
      if (!merge.ok) return { ok: false, stage: "merge", ...merge };
      if (dryRun) return { ok: true, dryRun: true, ...merge };
      const attemptOutDir = cleanupOutDir
        ? path.join(wrapperDir, "dist")
        : outDir;
      const built = runBuildPipeline({
        worktreeDir,
        t3Repo,
        outDir: attemptOutDir,
        typecheckCmd,
        buildCmd,
      });
      if (!built.ok) {
        if (!cleanupOutDir) fs.rmSync(outDir, { recursive: true, force: true });
        return { ok: false, stage: "build", ...built, warnings: merge.warnings, applied: merge.applied };
      }
      return {
        ok: true,
        source: "local-build",
        buildId,
        outDir: attemptOutDir,
        warnings: merge.warnings,
        baseLayer: baseLayer ? { name: baseLayer.name, commit: baseLayer.commit } : null,
        applied: baseLayer ? merge.applied.filter((item) => item.name !== baseLayer.name) : merge.applied,
        skipped: merge.skipped,
        autoResolved: merge.autoResolved,
      };
    } finally {
      removeTempWorktree(t3Repo, wrapperDir, worktreeDir);
    }
  };

  const primary = attempt(addOns);
  if (primary.ok || primary.stage !== "build") return primary;

  const isolation = [];
  let culprit = null;
  if (addOns.length === 1) {
    culprit = addOns[0].name;
  } else {
    for (const candidate of addOns) {
      const without = addOns.filter((item) => item.name !== candidate.name);
      const trial = attempt(without, { cleanupOutDir: true });
      isolation.push({ without: candidate.name, ok: trial.ok, phase: trial.phase ?? trial.kind ?? null });
      if (trial.ok) {
        culprit = candidate.name;
        break;
      }
    }
  }

  return {
    ok: false,
    kind: "build-failure",
    phase: primary.phase,
    output: primary.output,
    culprit,
    isolation,
    recommendation: culprit ? `off:${culprit}` : "inspect-build-error",
    warnings: primary.warnings,
    applied: primary.applied,
  };
}
