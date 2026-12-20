import { spawnSync } from "node:child_process";

export function runGit(args, { cwd, allowFail = false, input } = {}) {
  const result = spawnSync("git", args, {
    cwd,
    input,
    encoding: "utf8",
    maxBuffer: 50 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(`git ${args[0]} failed to start: ${result.error.message}`);
  }
  if (result.status !== 0 && !allowFail) {
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error(`git ${args.join(" ")} exited ${result.status}: ${detail}`);
  }
  return result;
}

export function runGitBuffer(args, { cwd, allowFail = false } = {}) {
  const result = spawnSync("git", args, {
    cwd,
    maxBuffer: 50 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(`git ${args[0]} failed to start: ${result.error.message}`);
  }
  if (result.status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(" ")} exited ${result.status}: ${result.stderr.toString("utf8").trim()}`);
  }
  return result;
}

export function revParse(repoDir, ref) {
  const res = runGit(["rev-parse", "--verify", ref], { cwd: repoDir, allowFail: true });
  return res.status === 0 ? res.stdout.trim() : null;
}

export function listDiffEntries(repoDir, baseRef, commitRef) {
  const res = runGit(["diff", "--name-status", "--no-renames", "-z", baseRef, commitRef], {
    cwd: repoDir,
  });
  const tokens = res.stdout.split("\0").filter((token) => token.length > 0);
  const entries = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const status = tokens[i];
    const filePath = tokens[i + 1];
    if (status && filePath) entries.push({ status, path: filePath });
  }
  return entries;
}

export function listDiffModes(repoDir, baseRef, commitRef) {
  const res = runGit(["diff", "--raw", "--no-renames", "-z", baseRef, commitRef], {
    cwd: repoDir,
  });
  const tokens = res.stdout.split("\0").filter((token) => token.length > 0);
  const entries = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const meta = tokens[i];
    const filePath = tokens[i + 1];
    if (!meta || !filePath) continue;
    const parts = meta.replace(/^:/, "").split(/\s+/);
    entries.push({ oldMode: parts[0], newMode: parts[1], status: parts[4], path: filePath });
  }
  return entries;
}

export function showFile(repoDir, ref, filePath) {
  const res = runGitBuffer(["show", `${ref}:${filePath}`], { cwd: repoDir, allowFail: true });
  return res.status === 0 ? res.stdout : null;
}
