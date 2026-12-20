# t3-plugins (unofficial)

Plugin manager and registry for combining T3 Code custom frontends.

## Install (15 seconds, no build needed)

```sh
npx --yes github:me-safty/t3-plugins init
```

1. Downloads the pre-built starter frontend (the **Settings → Add-ons** tab) into `~/.t3-plugins/current/`.
2. In T3 Code, select that real folder **once** via **View → Use Custom Frontend…** → `~/.t3-plugins/current` (never symlink it).
3. Open **Settings → Add-ons → Browse add-ons** to install plugins like **Thread bar** (`thread-bar`) directly from GitHub.

> On Linux or Windows, if T3 Code's version isn't auto-detected, pass `--tag v<version>`, e.g.:
> `npx --yes github:me-safty/t3-plugins init --tag v0.1.18-nightly.20261219.6465`

## How it works

- **Fast path (single approved plugin)**: `t3-plugins apply` downloads the matching pre-built `.tar.gz` bundle from GitHub Releases and swaps it atomically (`index.html` last) into `~/.t3-plugins/current/`.
- **Combo / custom path (2+ plugins or unlisted GitHub repo)**: `t3-plugins apply` auto-caches a shallow checkout of `pingdotgg/t3code` in `~/.t3-plugins/t3code`, 3-way merges each plugin's `apps/web/src/` diff (auto-merging translation JSON keys and single-line imports), typechecks, and runs Vite build locally.
- **Safe Keep / Go back**: `apply --wait` starts a 30-second rollback timer and a localhost token callback so clicking **Keep** or **Go back** in T3 Code confirms or restores `~/.t3-plugins/previous/` immediately.

## CLI commands

```sh
node ~/.t3-plugins/app/cli/index.mjs status --json
node ~/.t3-plugins/app/cli/index.mjs add thread-bar
node ~/.t3-plugins/app/cli/index.mjs update
node ~/.t3-plugins/app/cli/index.mjs apply --wait --json
node ~/.t3-plugins/app/cli/index.mjs off thread-bar
node ~/.t3-plugins/app/cli/index.mjs undo
```

## Tests

```sh
npm test
```
