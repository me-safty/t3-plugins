# Apply T3 Code plugins

Use `t3-plugins` to combine the user's enabled plugins onto the installed T3 Code version without editing their running frontend directly.

## Steps

1. Run `t3-plugins status --json` (or `node ~/.t3-plugins/app/cli/index.mjs status --json`) to inspect the installed T3 Code version, enabled plugins, and any pending Keep state.
2. Run `t3-plugins apply --wait --json` (or pass `--tag v<version>` on Linux/Windows if auto-detection fails).
3. Handle the JSON result:
   - **`ok: true`** with **`keepStatus: "kept"`**: Done — the new setup is live in `~/.t3-plugins/current/`.
   - **`ok: true`** without `--wait`: Tell the user the new setup is live in `~/.t3-plugins/current/` and remind them to keep it (`t3-plugins keep`) within 30 seconds or roll back (`t3-plugins undo`).
   - **`keepStatus: "rolled-back"`**: Ask which part looked or behaved wrong (or if the 30-second timer expired) before changing anything.
   - **`kind: "same-place"`**, **`kind: "code-clash"`**, or **`kind: "build-failure"`**: Follow [`fix-clash.md`](./fix-clash.md).
   - **`kind: "unsafe-paths"`** or **`kind: "unapproved-commit"`**: Stop immediately and report the exact paths or commit mismatch. Never bypass safety checks.
   - **Withdrawn warning** in `warnings`: Tell the user which plugin was withdrawn and recommend turning it off with `t3-plugins off <name>`.
4. Note on the first run: if T3 Code is not yet pointed at `~/.t3-plugins/current`, tell the user to select that real folder once via **View → Use Custom Frontend…** in T3 Code. Never symlink `current/`.
