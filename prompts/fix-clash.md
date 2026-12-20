# Resolve T3 Code plugin clashes

Follow these rules whenever `t3-plugins apply --json` stops with a clash or failure.

## Never ask the user about

- **Translation JSON files** (`apps/web/src/i18n/translations/*.json`): `t3-plugins` merges them by key automatically.
- **Import lines**: `t3-plugins` combines unique single-line imports automatically.

## Always ask the user before dropping behavior

Use the question tool (never prose) whenever a choice drops or alters what a plugin does. Put the recommended option first, marked `(Recommended)`.

## Clash kinds

| Kind | Meaning | Recommended option | Action after user answers |
| --- | --- | --- | --- |
| `code-clash` (same code, different purpose) | Two edits overlap in a file (`source: "addon-vs-addon"` or `"upstream-update"`). | **Keep both** | Combine both changes cleanly into a resolved file, save with `t3-plugins resolve --kind code-clash --addons <a,b> --file <path> --answer keep-both --patch <resolved-file>`, then rerun `t3-plugins apply --wait --json`. |
| `same-place` (same part of screen replaced twice) | Both plugins declare the same entry in `places`. | **Pick one**: the plugin in `recommendation` (fewer changed files / fewer fixes). | Save with `t3-plugins resolve --kind same-place --addons <a,b> --place <place> --answer pick:<name>`, then rerun `t3-plugins apply --wait --json`. |
| `build-failure` (combines, fails type check or build) | Type check or Vite build failed after merging. | Fix the error. After **two failed tries**, recommend turning off the culprit (`culprit` from the isolation step). | Try fixing once, then once more if it fails. If still failing, ask the user whether to run `t3-plugins off <culprit>` and rerun `apply`. |
| `rolled-back` (built, looked or acted wrong) | User did not press Keep (or ran `undo`). | Roll back to `previous/` (automatic after 30 s). | Ask which part looked or behaved wrong, adjust or disable the responsible plugin, and rerun `apply`. |

## Saving answers

Every saved answer is stored in `~/.t3-plugins/setup.json` with the **exact commits** of the participating plugins (or `t3:<tag>` for an upstream clash).

- While both commits stay the same, `t3-plugins apply` reuses the saved answer automatically.
- If either plugin updates to a new commit, the saved answer stops matching and you must check the clash again.
- Never silently reuse a resolution after a plugin's commit changes.

## Command reference

```sh
# Save a same-place pick
t3-plugins resolve --kind same-place --addons a,b --place thread-footer --answer pick:a

# Save a combined file resolution for a code clash
t3-plugins resolve --kind code-clash --addons a,b --file apps/web/src/Foo.tsx --answer keep-both --patch /tmp/Foo.resolved.tsx

# Turn off a failing plugin after 2 failed fix tries
t3-plugins off <culprit>
```
