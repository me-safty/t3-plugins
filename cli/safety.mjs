import path from "node:path";

const ALLOWED_PREFIX = "apps/web/src/";

export function validateAddOnDiffEntries(entries) {
  const rejected = [];
  for (const entry of entries) {
    const normalized = path.posix.normalize(entry.path);
    if (
      path.posix.isAbsolute(entry.path) ||
      normalized.startsWith("..") ||
      normalized !== entry.path ||
      !normalized.startsWith(ALLOWED_PREFIX)
    ) {
      rejected.push({ path: entry.path, reason: `outside ${ALLOWED_PREFIX}` });
      continue;
    }
    if (entry.newMode === "120000" || entry.oldMode === "120000") {
      rejected.push({ path: entry.path, reason: "symlinks are not allowed" });
    }
  }
  return {
    ok: rejected.length === 0,
    rejected,
  };
}

export function checkWithdrawn(addOnName, withdrawnEntries) {
  const match = withdrawnEntries.find((entry) =>
    typeof entry === "string" ? entry === addOnName : entry?.name === addOnName,
  );
  if (!match) return null;
  if (typeof match === "string") {
    return {
      name: addOnName,
      reason: "withdrawn from the registry",
      recommendation: `Turn off ${addOnName}: t3-frontends off ${addOnName}`,
    };
  }
  return {
    name: addOnName,
    reason: match.reason ?? "withdrawn from the registry",
    recommendation: match.recommendation ?? `Turn off ${addOnName}: t3-frontends off ${addOnName}`,
  };
}

export function checkApprovedCommit(addOn, registryEntry) {
  if (!registryEntry) {
    if (addOn.allowUnapproved) {
      return { ok: true, warning: `${addOn.name} is not in the registry (allowUnapproved set).` };
    }
    return {
      ok: false,
      error: `${addOn.name} is not in the registry. Pass --allow-unapproved for local testing.`,
    };
  }
  if (addOn.commit !== registryEntry.commit) {
    if (addOn.allowUnapproved) {
      return {
        ok: true,
        warning: `${addOn.name} commit ${addOn.commit.slice(0, 10)} differs from approved ${registryEntry.commit.slice(0, 10)}.`,
      };
    }
    return {
      ok: false,
      error: `${addOn.name} commit ${addOn.commit.slice(0, 10)} is not approved (approved: ${registryEntry.commit.slice(0, 10)}).`,
    };
  }
  return { ok: true, warning: null };
}
