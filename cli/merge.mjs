import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { listDiffModes, revParse, runGit, runGitBuffer, showFile } from "./git.mjs";
import { isTranslationJsonPath, mergeJson3Way } from "./json-merge.mjs";
import { checkApprovedCommit, checkWithdrawn, validateAddOnDiffEntries } from "./safety.mjs";
import { findSavedAnswer, getPaths, loadRegistryEntry, loadWithdrawn } from "./setup.mjs";

function isLocalPath(repo) {
  return path.isAbsolute(repo) || repo.startsWith("file://");
}

function resolveLocalRepoPath(repo) {
  if (repo.startsWith("file://")) return new URL(repo).pathname;
  return repo;
}

export function ensureAddOnRepo(addOn, homeDir) {
  if (isLocalPath(addOn.repo)) {
    const local = resolveLocalRepoPath(addOn.repo);
    if (!fs.existsSync(local)) {
      throw new Error(`Add-on repo not found at ${local}`);
    }
    return local;
  }
  const paths = getPaths(homeDir);
  const repoKey = crypto.createHash("sha256").update(addOn.repo).digest("hex").slice(0, 12);
  const repoDir = path.join(paths.cacheDir, `repo-${repoKey}.git`);
  if (!fs.existsSync(path.join(repoDir, "HEAD"))) {
    fs.mkdirSync(repoDir, { recursive: true });
    runGit(["init", "--bare"], { cwd: repoDir });
    runGit(["remote", "add", "origin", addOn.repo], { cwd: repoDir });
    runGit(["config", "remote.origin.promisor", "true"], { cwd: repoDir });
    runGit(["config", "remote.origin.partialclonefilter", "blob:none"], { cwd: repoDir });
  }
  if (!revParse(repoDir, addOn.baseTag)) {
    runGit(
      [
        "fetch",
        "--no-tags",
        "--filter=blob:none",
        "--depth=1",
        "origin",
        `refs/tags/${addOn.baseTag}:refs/tags/${addOn.baseTag}`,
      ],
      { cwd: repoDir },
    );
  }
  if (!revParse(repoDir, addOn.commit)) {
    runGit(["fetch", "--no-tags", "--filter=blob:none", "--depth=1", "origin", addOn.commit], {
      cwd: repoDir,
    });
  }
  return repoDir;
}

export function inspectAddOnSafety({ addOn, homeDir, registryDir, allowMissingCommit = false }) {
  const registryEntry = loadRegistryEntry(addOn.name, registryDir);
  const withdrawnEntries = loadWithdrawn(registryDir);
  const warnings = [];
  const withdrawn = checkWithdrawn(addOn.name, withdrawnEntries);
  if (withdrawn) warnings.push(withdrawn);

  const approval = checkApprovedCommit(addOn, registryEntry);
  if (!approval.ok) {
    return { ok: false, kind: "unapproved-commit", error: approval.error, warnings };
  }
  if (approval.warning) warnings.push({ name: addOn.name, reason: approval.warning });

  if (allowMissingCommit) return { ok: true, warnings, entries: [] };

  const repoDir = ensureAddOnRepo(addOn, homeDir);
  const commitSha = revParse(repoDir, addOn.commit);
  if (!commitSha) {
    return {
      ok: false,
      kind: "missing-commit",
      error: `Commit ${addOn.commit} not found in ${addOn.repo}`,
      warnings,
    };
  }
  const baseSha = revParse(repoDir, addOn.baseTag);
  if (!baseSha) {
    return {
      ok: false,
      kind: "missing-base-tag",
      error: `Base tag ${addOn.baseTag} not found in ${addOn.repo}`,
      warnings,
    };
  }

  const entries = listDiffModes(repoDir, baseSha, commitSha);
  const pathCheck = validateAddOnDiffEntries(entries);
  if (!pathCheck.ok) {
    return {
      ok: false,
      kind: "unsafe-paths",
      addon: addOn.name,
      rejected: pathCheck.rejected,
      error: `${addOn.name} changes files outside apps/web/src/ or uses symlinks.`,
      warnings,
    };
  }
  return { ok: true, warnings, repoDir, baseSha, commitSha, entries };
}

function findSamePlaceClashes(addOns) {
  const clashes = [];
  for (let i = 0; i < addOns.length; i += 1) {
    const a = addOns[i];
    const placesA = new Set(a.places ?? []);
    for (let j = i + 1; j < addOns.length; j += 1) {
      const b = addOns[j];
      for (const place of b.places ?? []) {
        if (placesA.has(place)) clashes.push({ a, b, place });
      }
    }
  }
  return clashes;
}

function isImportBlock(lines) {
  return lines.every((line) => {
    const trimmed = line.trim();
    return (
      trimmed === "" ||
      trimmed.startsWith("import ") ||
      trimmed.startsWith("import{") ||
      trimmed.startsWith("} from ") ||
      /^[A-Za-z0-9_$,\s*]+,?$/.test(trimmed)
    );
  });
}

function tryAutoMergeImportConflicts(mergedText) {
  const lines = mergedText.split("\n");
  const out = [];
  let autoCount = 0;
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].startsWith("<<<<<<<")) {
      out.push(lines[i]);
      i += 1;
      continue;
    }
    const oursLines = [];
    const theirsLines = [];
    let j = i + 1;
    let mode = "ours";
    while (j < lines.length && !lines[j].startsWith(">>>>>>>")) {
      if (lines[j].startsWith("|||||||")) {
        mode = "base";
      } else if (lines[j].startsWith("=======")) {
        mode = "theirs";
      } else if (mode === "ours") {
        oursLines.push(lines[j]);
      } else if (mode === "theirs") {
        theirsLines.push(lines[j]);
      }
      j += 1;
    }
    if (j >= lines.length || !isImportBlock(oursLines) || !isImportBlock(theirsLines)) {
      return { resolved: false, text: mergedText, autoCount: 0 };
    }
    const combined = [];
    const seen = new Set();
    for (const line of [...oursLines, ...theirsLines]) {
      const key = line.trim();
      if (key === "" || seen.has(key)) continue;
      seen.add(key);
      combined.push(line);
    }
    // Only auto-merge clean single-line import statements (never multiline brace blocks).
    const allSingleLine = combined.every(
      (line) => line.trim().startsWith("import ") && (line.includes(" from ") || line.trim().endsWith(";")),
    );
    if (!allSingleLine) {
      return { resolved: false, text: mergedText, autoCount: 0 };
    }
    out.push(...combined);
    autoCount += 1;
    i = j + 1;
  }
  return { resolved: true, text: out.join("\n"), autoCount };
}

function extractConflictHunks(mergedText) {
  const lines = mergedText.split("\n");
  const hunks = [];
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].startsWith("<<<<<<<")) {
      i += 1;
      continue;
    }
    const startLine = i + 1;
    const block = [lines[i]];
    let j = i + 1;
    while (j < lines.length && !lines[j].startsWith(">>>>>>>")) {
      block.push(lines[j]);
      j += 1;
    }
    if (j < lines.length) block.push(lines[j]);
    hunks.push({ startLine, content: block.join("\n") });
    i = j + 1;
  }
  return hunks;
}

function mergeFile3Way({ oursBuffer, baseBuffer, theirsBuffer }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-merge-"));
  try {
    const oursFile = path.join(tmpDir, "ours");
    const baseFile = path.join(tmpDir, "base");
    const theirsFile = path.join(tmpDir, "theirs");
    fs.writeFileSync(oursFile, oursBuffer);
    fs.writeFileSync(baseFile, baseBuffer);
    fs.writeFileSync(theirsFile, theirsBuffer);
    const res = runGitBuffer(["merge-file", "-p", oursFile, baseFile, theirsFile], {
      allowFail: true,
    });
    if (res.status === 0) {
      return { ok: true, content: res.stdout, autoResolvedImports: false };
    }
    const mergedText = res.stdout.toString("utf8");
    const auto = tryAutoMergeImportConflicts(mergedText);
    if (auto.resolved && auto.autoCount > 0) {
      return {
        ok: true,
        content: Buffer.from(auto.text, "utf8"),
        autoResolvedImports: true,
      };
    }
    return {
      ok: false,
      content: res.stdout,
      hunks: extractConflictHunks(mergedText),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function applyAddOnsToWorktree({
  worktreeDir,
  targetTag,
  addOns,
  answers = [],
  homeDir,
  registryDir,
}) {
  const warnings = [];
  const autoResolved = [];
  const skipped = [];
  const applied = [];
  const touchedBy = new Map();

  // 1. Validate every enabled add-on first (paths, approval, withdrawn).
  const inspected = [];
  for (const addOn of addOns) {
    const check = inspectAddOnSafety({ addOn, homeDir, registryDir });
    warnings.push(...check.warnings);
    if (!check.ok) {
      return { ...check, warnings, applied, skipped, autoResolved };
    }
    inspected.push({ addOn, ...check });
  }

  // 2. Detect same-place clashes before touching files.
  const dropped = new Set();
  for (const { a, b, place } of findSamePlaceClashes(addOns)) {
    if (dropped.has(a.name) || dropped.has(b.name)) continue;
    const saved = findSavedAnswer(answers, {
      kind: "same-place",
      participants: [
        { name: a.name, commit: a.commit },
        { name: b.name, commit: b.commit },
      ],
      place,
    });
    if (saved) {
      if (saved.answer === `pick:${a.name}` || saved.answer === `off:${b.name}`) {
        dropped.add(b.name);
        skipped.push({ name: b.name, reason: `saved same-place answer for ${place}: kept ${a.name}` });
      } else if (saved.answer === `pick:${b.name}` || saved.answer === `off:${a.name}`) {
        dropped.add(a.name);
        skipped.push({ name: a.name, reason: `saved same-place answer for ${place}: kept ${b.name}` });
      } else if (saved.answer === "keep-both") {
        autoResolved.push({ kind: "same-place", place, addons: [a.name, b.name], resolution: "keep-both (saved)" });
      }
      continue;
    }

    const countA = inspected.find((item) => item.addOn.name === a.name)?.entries.length ?? 0;
    const countB = inspected.find((item) => item.addOn.name === b.name)?.entries.length ?? 0;
    const recommended = countA <= countB ? a.name : b.name;
    return {
      ok: false,
      kind: "same-place",
      place,
      addons: [
        { name: a.name, commit: a.commit, changedFiles: countA },
        { name: b.name, commit: b.commit, changedFiles: countB },
      ],
      recommendation: `pick:${recommended}`,
      warnings,
      applied,
      skipped,
      autoResolved,
    };
  }

  // 3. Apply each remaining add-on in order.
  for (const item of inspected) {
    const { addOn, repoDir, baseSha, commitSha, entries } = item;
    if (dropped.has(addOn.name)) continue;
    const conflicts = [];

    for (const entry of entries) {
      const targetPath = path.join(worktreeDir, entry.path);
      const baseBuf = entry.status === "A" ? null : showFile(repoDir, baseSha, entry.path);
      const theirsBuf = entry.status === "D" ? null : showFile(repoDir, commitSha, entry.path);
      const oursBuf = fs.existsSync(targetPath) ? fs.readFileSync(targetPath) : null;

      if (isTranslationJsonPath(entry.path)) {
        const merged = mergeJson3Way({
          baseText: baseBuf?.toString("utf8") ?? null,
          oursText: oursBuf?.toString("utf8") ?? null,
          theirsText: theirsBuf?.toString("utf8") ?? null,
        });
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, merged.text, "utf8");
        for (const item of merged.autoResolved) {
          autoResolved.push({
            kind: "translation",
            addon: addOn.name,
            file: entry.path,
            ...item,
          });
        }
        continue;
      }

      if (entry.status === "A") {
        if (oursBuf === null || oursBuf.equals(theirsBuf)) {
          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
          fs.writeFileSync(targetPath, theirsBuf);
        } else {
          const merged = mergeFile3Way({
            oursBuffer: oursBuf,
            baseBuffer: Buffer.alloc(0),
            theirsBuffer: theirsBuf,
          });
          if (merged.ok) {
            fs.writeFileSync(targetPath, merged.content);
            if (merged.autoResolvedImports) {
              autoResolved.push({ kind: "import", addon: addOn.name, file: entry.path });
            }
          } else {
            conflicts.push({
              file: entry.path,
              hunks: merged.hunks,
              otherAddOns: touchedBy.get(entry.path) ?? [],
            });
          }
        }
      } else if (entry.status === "D") {
        if (oursBuf === null || (baseBuf !== null && oursBuf.equals(baseBuf))) {
          fs.rmSync(targetPath, { force: true });
        } else {
          conflicts.push({
            file: entry.path,
            hunks: [{ startLine: 1, content: "Deleted by add-on, modified locally or by another add-on." }],
            otherAddOns: touchedBy.get(entry.path) ?? [],
          });
        }
      } else {
        if (oursBuf === null) {
          conflicts.push({
            file: entry.path,
            hunks: [{ startLine: 1, content: "Modified by add-on, missing in target T3 Code tag." }],
            otherAddOns: touchedBy.get(entry.path) ?? [],
          });
          continue;
        }
        const merged = mergeFile3Way({
          oursBuffer: oursBuf,
          baseBuffer: baseBuf ?? Buffer.alloc(0),
          theirsBuffer: theirsBuf ?? Buffer.alloc(0),
        });
        if (merged.ok) {
          fs.writeFileSync(targetPath, merged.content);
          if (merged.autoResolvedImports) {
            autoResolved.push({ kind: "import", addon: addOn.name, file: entry.path });
          }
        } else {
          const otherAddOns = touchedBy.get(entry.path) ?? [];
          const participants =
            otherAddOns.length > 0
              ? [
                  ...otherAddOns.map((otherName) => {
                    const other = addOns.find((entry) => entry.name === otherName);
                    return { name: otherName, commit: other?.commit ?? "unknown" };
                  }),
                  { name: addOn.name, commit: addOn.commit },
                ]
              : [
                  { name: `t3:${targetTag}`, commit: targetTag },
                  { name: addOn.name, commit: addOn.commit },
                ];
          const saved = findSavedAnswer(answers, {
            kind: "code-clash",
            participants,
            file: entry.path,
          });
          if (saved?.resolutionFile && fs.existsSync(saved.resolutionFile)) {
            fs.writeFileSync(targetPath, fs.readFileSync(saved.resolutionFile));
            autoResolved.push({
              kind: "code-clash",
              addon: addOn.name,
              file: entry.path,
              resolution: `saved resolution (${saved.answer})`,
            });
          } else if (saved?.answer === "pick:ours") {
            autoResolved.push({
              kind: "code-clash",
              addon: addOn.name,
              file: entry.path,
              resolution: "saved pick:ours",
            });
          } else if (saved?.answer === "pick:theirs" && theirsBuf !== null) {
            fs.writeFileSync(targetPath, theirsBuf);
            autoResolved.push({
              kind: "code-clash",
              addon: addOn.name,
              file: entry.path,
              resolution: "saved pick:theirs",
            });
          } else {
            conflicts.push({
              file: entry.path,
              hunks: merged.hunks,
              otherAddOns,
              participants,
              source: otherAddOns.length > 0 ? "addon-vs-addon" : "upstream-update",
            });
          }
        }
      }

      const owners = touchedBy.get(entry.path) ?? [];
      if (!owners.includes(addOn.name)) touchedBy.set(entry.path, [...owners, addOn.name]);
    }

    if (conflicts.length > 0) {
      return {
        ok: false,
        kind: "code-clash",
        addon: addOn.name,
        commit: addOn.commit,
        targetTag,
        conflicts,
        recommendation: "keep-both",
        warnings,
        applied,
        skipped,
        autoResolved,
      };
    }

    applied.push({ name: addOn.name, commit: addOn.commit, files: entries.length });
  }

  return { ok: true, warnings, applied, skipped, autoResolved };
}
