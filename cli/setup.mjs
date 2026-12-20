import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const REPO_ROOT = path.resolve(import.meta.dirname, "..");
export const REGISTRY_DIR = path.join(REPO_ROOT, "registry");
export const BASE_LAYER_NAME = "addons-manager";
export const DEFAULT_REGISTRY_REPO = "me-safty/t3-plugins";
export const DEFAULT_UPSTREAM_T3_REPO = "https://github.com/pingdotgg/t3code.git";

export function loadBaseLayer(registryDir = REGISTRY_DIR) {
  const entry = loadRegistryEntry(BASE_LAYER_NAME, registryDir);
  if (!entry) return null;
  return {
    name: entry.name,
    repo: entry.repo,
    commit: entry.commit,
    baseTag: entry.baseTag,
    places: entry.places ?? [],
    enabled: true,
    allowUnapproved: false,
  };
}

export function getHomeDir(override) {
  return override || process.env.T3_PLUGINS_HOME || path.join(os.homedir(), ".t3-plugins");
}

export function getPaths(homeDir) {
  const appDir = path.join(homeDir, "app");
  return {
    homeDir,
    appDir,
    appCliPath: path.join(appDir, "cli", "index.mjs"),
    appRegistryDir: path.join(appDir, "registry"),
    setupFile: path.join(homeDir, "setup.json"),
    stateFile: path.join(homeDir, "state.json"),
    buildsDir: path.join(homeDir, "builds"),
    currentDir: path.join(homeDir, "current"),
    previousDir: path.join(homeDir, "previous"),
    resolutionsDir: path.join(homeDir, "resolutions"),
    cacheDir: path.join(homeDir, "cache"),
    t3CacheDir: path.join(homeDir, "t3code"),
  };
}

export function ensureHome(homeDir) {
  const paths = getPaths(homeDir);
  for (const dir of [paths.homeDir, paths.buildsDir, paths.resolutionsDir, paths.cacheDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return paths;
}

export function installSelfToAppDir(homeDir) {
  const paths = ensureHome(homeDir);
  const resolvedSrc = fs.realpathSync(REPO_ROOT);
  const existingDst = fs.existsSync(paths.appDir) ? fs.realpathSync(paths.appDir) : null;
  if (existingDst === resolvedSrc) {
    return paths.appCliPath;
  }
  fs.mkdirSync(paths.appDir, { recursive: true });
  for (const entry of ["cli", "prompts", "registry", "package.json"]) {
    const src = path.join(REPO_ROOT, entry);
    const dst = path.join(paths.appDir, entry);
    if (!fs.existsSync(src)) continue;
    fs.rmSync(dst, { recursive: true, force: true });
    fs.cpSync(src, dst, { recursive: true });
  }
  return paths.appCliPath;
}

export function loadJson(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export function saveJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
}

export function loadSetup(homeDir) {
  const paths = getPaths(homeDir);
  const raw = loadJson(paths.setupFile, null);
  const defaultRegistryRepo = process.env.T3_PLUGINS_REGISTRY_REPO || DEFAULT_REGISTRY_REPO;
  if (!raw) {
    return {
      version: 1,
      t3Repo: process.env.T3_PLUGINS_T3_REPO ?? null,
      cliPath: fs.existsSync(paths.appCliPath) ? paths.appCliPath : null,
      registryRepo: defaultRegistryRepo,
      addOns: [],
      answers: [],
    };
  }
  return {
    version: raw.version ?? 1,
    t3Repo: raw.t3Repo ?? process.env.T3_PLUGINS_T3_REPO ?? null,
    cliPath: raw.cliPath ?? (fs.existsSync(paths.appCliPath) ? paths.appCliPath : null),
    registryRepo: raw.registryRepo ?? defaultRegistryRepo,
    addOns: Array.isArray(raw.addOns) ? raw.addOns : [],
    answers: Array.isArray(raw.answers) ? raw.answers : [],
  };
}

export function saveSetup(homeDir, setup) {
  const paths = ensureHome(homeDir);
  saveJson(paths.setupFile, setup);
}

export function loadState(homeDir) {
  const paths = getPaths(homeDir);
  return loadJson(paths.stateFile, {
    status: "idle",
    buildId: null,
    previousBuildId: null,
    t3Tag: null,
    addOns: [],
    appliedAt: null,
    expiresAt: null,
  });
}

export function saveState(homeDir, state) {
  const paths = ensureHome(homeDir);
  saveJson(paths.stateFile, state);
}

export function loadRegistryEntry(name, registryDir = REGISTRY_DIR) {
  const filePath = path.join(registryDir, `${name}.json`);
  if (fs.existsSync(filePath)) {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  }
  const indexPath = path.join(registryDir, "index.json");
  if (fs.existsSync(indexPath)) {
    const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    const match = Array.isArray(index?.plugins)
      ? index.plugins.find((item) => item?.name === name)
      : null;
    if (match) return match;
  }
  return null;
}

export function loadRegistryIndex(registryDir = REGISTRY_DIR) {
  const indexPath = path.join(registryDir, "index.json");
  const index = loadJson(indexPath, null);
  if (Array.isArray(index?.plugins)) return index.plugins;
  return [];
}

export function loadWithdrawn(registryDir = REGISTRY_DIR) {
  const filePath = path.join(registryDir, "withdrawn.json");
  return loadJson(filePath, []);
}

export function normalizeAnswerKey({ kind, participants, place = null, file = null }) {
  const sorted = [...participants]
    .map((p) => ({ name: p.name, commit: p.commit }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { kind, participants: sorted, place, file };
}

export function findSavedAnswer(answers, query) {
  const want = normalizeAnswerKey(query);
  return (
    answers.find((entry) => {
      if (entry.kind !== want.kind) return false;
      if ((entry.place ?? null) !== want.place) return false;
      if ((entry.file ?? null) !== want.file) return false;
      if (!Array.isArray(entry.participants) || entry.participants.length !== want.participants.length) {
        return false;
      }
      const have = [...entry.participants].sort((a, b) => a.name.localeCompare(b.name));
      return have.every(
        (p, index) => p.name === want.participants[index].name && p.commit === want.participants[index].commit,
      );
    }) ?? null
  );
}

export function upsertSavedAnswer(setup, answerEntry) {
  const normalized = normalizeAnswerKey(answerEntry);
  const next = setup.answers.filter((entry) => {
    if (entry.kind !== normalized.kind) return true;
    if ((entry.place ?? null) !== normalized.place) return true;
    if ((entry.file ?? null) !== normalized.file) return true;
    if (!Array.isArray(entry.participants) || entry.participants.length !== normalized.participants.length) {
      return true;
    }
    const have = [...entry.participants].sort((a, b) => a.name.localeCompare(b.name));
    return !have.every((p, index) => p.name === normalized.participants[index].name);
  });
  next.push({
    ...answerEntry,
    participants: normalized.participants,
    place: normalized.place,
    file: normalized.file,
    savedAt: new Date().toISOString(),
  });
  return { ...setup, answers: next };
}
