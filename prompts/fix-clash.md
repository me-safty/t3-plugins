# Resolve T3 Code add-on clashes

Follow these rules whenever `t3-frontends apply --json` stops with a clash or failure.

## Never ask the user about

- **Translation JSON files** (`apps/web/src/i18n/translations/*.json`): `t3-frontends` merges them by key automatically.
- **Import lines**: `t3-frontends` combines unique single-line imports automatically.

## Always ask the user before dropping behavior

Use the question tool (never prose) whenever a choice drops or alters what an add-on does. Put the recommended option first, marked `(Recommended)`.

## Clash kinds

| Kind | Meaning | Recommended option | Action after user answers |
| --- | --- | --- | --- |
| `code-clash` (same code, different purpose) | Two edits overlap in a file (`source: "addon-vs-addon"` or `"upstream-update"`). | **Keep both** | Combine both changes cleanly into a resolved file, save with `t3-frontends resolve --kind code-clash --addons <a,b> --file <path> --answer keep-both --patch <resolved-file>`, then rerun `t3-frontends apply --json`. |
| `same-place` (same part of screen replaced twice) | Both add-ons declare the same entry in `places`. | **Pick one**: the add-on in `recommendation` (fewer changed files / fewer fixes). | Save with `t3-frontends resolve --kind same-place --addons <a,b> --place <place> --answer pick:<name>`, then rerun `t3-frontends apply --json`. |
| `build-failure` (combines, fails type check or build) | Type check or Vite build failed after merging. | Fix the error. After **two failed tries**, recommend turning off the culprit (`culprit` from the isolation step). | Try fixing once, then once more if it fails. If still failing, ask the user whether to run `t3-frontends off <culprit>` and rerun `apply`. |
| `rolled-back` (built, looked or acted wrong) | User did not press Keep (or ran `undo`). | Roll back to `previous/` (automatic after 30 s). | Ask which part looked or behaved wrong, adjust or disable the responsible add-on, and rerun `apply`. |

## Saving answers

Every saved answer is stored in `~/.t3-frontends/setup.json` with the **exact commits** of the participating add-ons (or `t3:<tag>` for an upstream clash).

- While both commits stay the same, `t3-frontends apply` reuses the saved answer automatically.
- If either add-on updates to a new commit, the saved answer stops matching and you must check the clash again.
- Never silently reuse a resolution after an add-on's commit changes.

## Command reference

```sh
# Save a same-place pick
t3-frontends resolve --kind same-place --addons a,b --place thread-footer --answer pick:a

# Save a combined file resolution for a code clash
t3-frontends resolve --kind code-clash --addons a,b --file apps/web/src/Foo.tsx --answer keep-both --patch /tmp/Foo.resolved.tsx

# Turn off a failing add-on after 2 failed fix tries
t3-frontends off <culprit>
```
