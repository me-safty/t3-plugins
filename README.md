# t3-frontends (unofficial)

Local helper and registry for combining T3 Code custom frontends.

## Status

Implements Steps 1–3 of the local build plan (no public publishing yet):

1. Minimal-diff `thread-bar` updated for T3 Code `v0.1.18-nightly.20261219.6465`.
2. Zero-dependency Node CLI (`cli/index.mjs`) with add/remove/on/off/order/check/resolve/apply/keep/undo/status, JSON-key translation merging, import auto-merge, safety checks, culprit isolation, atomic `index.html`-last swapping into a real `current/` folder, and 30-second Keep/rollback.
3. Agent instructions (`prompts/apply.md`, `prompts/fix-clash.md`) covering all 4 clash kinds.

## Quick start

```sh
node cli/index.mjs set-t3-repo ~/code/t3code-custom
node cli/index.mjs add thread-bar
node cli/index.mjs add compact-title
node cli/index.mjs apply --json
node cli/index.mjs keep
```

Select `~/.t3-frontends/current` once in T3 Code via **View → Use Custom Frontend…**.

## Tests

```sh
npm test
```
