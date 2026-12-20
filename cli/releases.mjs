import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULT_REGISTRY_REPO, getPaths } from "./setup.mjs";

export function selectReleaseBundleKey({ enabledAddOns }) {
  if (enabledAddOns.length === 0) return "starter";
  if (enabledAddOns.length === 1 && !enabledAddOns[0].allowUnapproved) {
    return enabledAddOns[0].name;
  }
  return null;
}

function listTarEntries(archivePath) {
  const res = spawnSync("tar", ["-tzf", archivePath], { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`tar -tzf failed: ${(res.stderr || res.stdout || "").trim()}`);
  }
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function assertSafeTarEntries(entries) {
  for (const entry of entries) {
    const cleaned = entry.replace(/^\.\//, "");
    if (!cleaned || cleaned === ".") continue;
    const normalized = path.posix.normalize(cleaned);
    if (
      path.posix.isAbsolute(cleaned) ||
      normalized.startsWith("..") ||
      normalized.includes("/../")
    ) {
      throw new Error(`Unsafe archive entry rejected: ${entry}`);
    }
  }
}

export function extractTarGz(archivePath, destDir) {
  const entries = listTarEntries(archivePath);
  assertSafeTarEntries(entries);
  fs.mkdirSync(destDir, { recursive: true });
  const res = spawnSync("tar", ["-xzf", archivePath, "-C", destDir], { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`tar -xzf failed: ${(res.stderr || res.stdout || "").trim()}`);
  }
}

export function packBundle({ distDir, outArchive }) {
  const resolvedDist = path.resolve(distDir);
  if (!fs.existsSync(path.join(resolvedDist, "index.html"))) {
    throw new Error(`Bundle directory ${resolvedDist} does not contain index.html.`);
  }
  const resolvedOut = path.resolve(outArchive);
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  const res = spawnSync("tar", ["-czf", resolvedOut, "-C", resolvedDist, "."], {
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`tar -czf failed: ${(res.stderr || res.stdout || "").trim()}`);
  }
  return resolvedOut;
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { "user-agent": "t3-plugins-cli" },
  });
  if (!res.ok) return null;
  return res.json();
}

async function downloadFile(url, destPath) {
  const res = await fetch(url, {
    headers: { "user-agent": "t3-plugins-cli" },
  });
  if (!res.ok) return false;
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, buf);
  return true;
}

function manifestMatches({ manifest, targetTag, baseLayer, enabledAddOns, bundleKey }) {
  if (!manifest || manifest.t3Tag !== targetTag) return false;
  if (baseLayer && manifest.baseLayer?.commit !== baseLayer.commit) return false;
  const bundle = manifest.bundles?.[bundleKey];
  if (!bundle || typeof bundle.asset !== "string") return false;
  const manifestAddOns = Array.isArray(bundle.addOns) ? bundle.addOns : [];
  if (manifestAddOns.length !== enabledAddOns.length) return false;
  return enabledAddOns.every(
    (entry, idx) =>
      manifestAddOns[idx]?.name === entry.name && manifestAddOns[idx]?.commit === entry.commit,
  );
}

export async function tryDownloadReleaseBundle({
  homeDir,
  targetTag,
  baseLayer,
  enabledAddOns,
  registryRepo = DEFAULT_REGISTRY_REPO,
  releasesDir = null,
}) {
  const bundleKey = selectReleaseBundleKey({ enabledAddOns });
  if (!bundleKey) return null;

  let manifest = null;
  if (releasesDir) {
    const localManifest = path.join(releasesDir, "manifest.json");
    if (!fs.existsSync(localManifest)) return null;
    manifest = JSON.parse(fs.readFileSync(localManifest, "utf8"));
  } else {
    const manifestUrl = `https://github.com/${registryRepo}/releases/download/${encodeURIComponent(targetTag)}/manifest.json`;
    manifest = await fetchJson(manifestUrl).catch(() => null);
  }

  if (!manifestMatches({ manifest, targetTag, baseLayer, enabledAddOns, bundleKey })) {
    return null;
  }

  const assetName = manifest.bundles[bundleKey].asset;
  const paths = getPaths(homeDir);
  const buildId = `${targetTag}-rel-${Date.now()}`;
  const outDir = path.join(paths.buildsDir, buildId);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3p-rel-"));
  try {
    const archivePath = path.join(tmpDir, assetName);
    if (releasesDir) {
      const localAsset = path.join(releasesDir, assetName);
      if (!fs.existsSync(localAsset)) return null;
      fs.copyFileSync(localAsset, archivePath);
    } else {
      const assetUrl = `https://github.com/${registryRepo}/releases/download/${encodeURIComponent(targetTag)}/${encodeURIComponent(assetName)}`;
      const ok = await downloadFile(assetUrl, archivePath).catch(() => false);
      if (!ok) return null;
    }

    extractTarGz(archivePath, outDir);
    if (!fs.existsSync(path.join(outDir, "index.html"))) {
      fs.rmSync(outDir, { recursive: true, force: true });
      return null;
    }

    return {
      ok: true,
      source: "release",
      asset: assetName,
      buildId,
      outDir,
      warnings: [],
      baseLayer: baseLayer ? { name: baseLayer.name, commit: baseLayer.commit } : null,
      applied: enabledAddOns.map((item) => ({ name: item.name, commit: item.commit, files: 0 })),
      skipped: [],
      autoResolved: [],
    };
  } catch {
    fs.rmSync(outDir, { recursive: true, force: true });
    return null;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function fetchLatestReleaseTag(registryRepo = DEFAULT_REGISTRY_REPO) {
  const data = await fetchJson(
    `https://api.github.com/repos/${registryRepo}/releases/latest`,
  ).catch(() => null);
  return typeof data?.tag_name === "string" ? data.tag_name : null;
}

export async function syncRegistryFromGitHub({
  registryRepo = DEFAULT_REGISTRY_REPO,
  registryDir,
}) {
  const baseUrl = `https://raw.githubusercontent.com/${registryRepo}/main/registry`;
  const index = await fetchJson(`${baseUrl}/index.json`).catch(() => null);
  if (!index || !Array.isArray(index.plugins)) return { ok: false, updated: 0 };

  fs.mkdirSync(registryDir, { recursive: true });
  fs.writeFileSync(path.join(registryDir, "index.json"), `${JSON.stringify(index, null, 2)}\n`);

  const withdrawn = await fetchJson(`${baseUrl}/withdrawn.json`).catch(() => null);
  if (Array.isArray(withdrawn)) {
    fs.writeFileSync(
      path.join(registryDir, "withdrawn.json"),
      `${JSON.stringify(withdrawn, null, 2)}\n`,
    );
  }

  const baseLayer = await fetchJson(`${baseUrl}/addons-manager.json`).catch(() => null);
  if (baseLayer && baseLayer.name === "addons-manager") {
    fs.writeFileSync(
      path.join(registryDir, "addons-manager.json"),
      `${JSON.stringify(baseLayer, null, 2)}\n`,
    );
  }

  let updated = 0;
  for (const plugin of index.plugins) {
    if (!plugin?.name) continue;
    fs.writeFileSync(
      path.join(registryDir, `${plugin.name}.json`),
      `${JSON.stringify(plugin, null, 2)}\n`,
    );
    updated += 1;
  }
  return { ok: true, updated };
}

export async function selfUpdateAppDir({
  registryRepo = DEFAULT_REGISTRY_REPO,
  homeDir,
  sourceDir = null,
}) {
  const paths = getPaths(homeDir);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3p-self-"));
  try {
    let extractedRoot = sourceDir ? path.resolve(sourceDir) : null;
    if (!extractedRoot) {
      const archivePath = path.join(tmpDir, "main.tar.gz");
      const url = `https://github.com/${registryRepo}/archive/refs/heads/main.tar.gz`;
      const ok = await downloadFile(url, archivePath).catch(() => false);
      if (!ok) return { ok: false, error: `Failed to download ${url}` };
      const unpackDir = path.join(tmpDir, "unpacked");
      extractTarGz(archivePath, unpackDir);
      const entries = fs.readdirSync(unpackDir, { withFileTypes: true }).filter((e) => e.isDirectory());
      extractedRoot = entries[0] ? path.join(unpackDir, entries[0].name) : unpackDir;
    }

    if (!fs.existsSync(path.join(extractedRoot, "cli", "index.mjs"))) {
      return { ok: false, error: "Downloaded archive is missing cli/index.mjs" };
    }

    fs.mkdirSync(paths.appDir, { recursive: true });
    for (const entry of ["cli", "prompts", "registry", "package.json"]) {
      const src = path.join(extractedRoot, entry);
      const dst = path.join(paths.appDir, entry);
      if (!fs.existsSync(src)) continue;
      fs.rmSync(dst, { recursive: true, force: true });
      fs.cpSync(src, dst, { recursive: true });
    }
    return { ok: true, appDir: paths.appDir, cliPath: paths.appCliPath };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
