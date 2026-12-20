function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stableStringify(value) {
  return JSON.stringify(value);
}

/**
 * 3-way merge of flat or nested JSON objects by key.
 * Used for translation catalogs so new keys never clash by line number.
 * Preserves existing formatting when only appending keys.
 */
export function mergeJson3Way({ baseText, oursText, theirsText }) {
  const base = baseText == null ? {} : JSON.parse(baseText);
  const ours = oursText == null ? {} : JSON.parse(oursText);
  const theirs = theirsText == null ? {} : JSON.parse(theirsText);

  if (!isPlainObject(base) || !isPlainObject(ours) || !isPlainObject(theirs)) {
    throw new Error("JSON key merge expects top-level objects");
  }

  const merged = { ...ours };
  const added = [];
  const updated = [];
  const deleted = [];
  const autoResolved = [];

  const keys = new Set([...Object.keys(base), ...Object.keys(ours), ...Object.keys(theirs)]);
  for (const key of keys) {
    const inBase = Object.hasOwn(base, key);
    const inOurs = Object.hasOwn(ours, key);
    const inTheirs = Object.hasOwn(theirs, key);

    const bVal = inBase ? stableStringify(base[key]) : undefined;
    const oVal = inOurs ? stableStringify(ours[key]) : undefined;
    const tVal = inTheirs ? stableStringify(theirs[key]) : undefined;

    if (bVal === tVal) continue;

    if (bVal === oVal) {
      if (inTheirs) {
        merged[key] = theirs[key];
        (inOurs ? updated : added).push(key);
      } else if (inOurs) {
        delete merged[key];
        deleted.push(key);
      }
      continue;
    }

    if (oVal === tVal) continue;

    // Both upstream/earlier add-on and this add-on changed the same key differently.
    // Per plan rules ("Never ask about translation files"), keep existing wording when both modified.
    if (inOurs) {
      autoResolved.push({ key, kept: "ours", reason: "both changed key to different values" });
    } else if (inTheirs) {
      merged[key] = theirs[key];
      added.push(key);
    }
  }

  let text;
  if (oursText != null && updated.length === 0 && deleted.length === 0) {
    if (added.length === 0) {
      text = oursText;
    } else {
      const idx = oursText.lastIndexOf("\n}");
      if (idx >= 0) {
        const before = oursText.slice(0, idx).replace(/\s*$/, "");
        const sep = before.endsWith("{") ? "\n" : ",\n";
        const lines = added.map((key) => `  ${JSON.stringify(key)}: ${JSON.stringify(merged[key])}`);
        text = `${before}${sep}${lines.join(",\n")}\n}\n`;
      } else {
        text = `${JSON.stringify(merged, null, 2)}\n`;
      }
    }
  } else {
    text = `${JSON.stringify(merged, null, 2)}\n`;
  }
  return { text, added, updated, deleted, autoResolved };
}

export function isTranslationJsonPath(relPath) {
  return /^apps\/web\/src\/i18n\/translations\/[^/]+\.json$/.test(relPath);
}
