# Apply T3 Code add-ons

Use `t3-frontends` to combine the user's enabled add-ons onto the installed T3 Code version without editing their running frontend directly.

## Steps

1. Run `t3-frontends status --json` to inspect the installed T3 Code version, enabled add-ons, and any pending Keep state.
2. Run `t3-frontends apply --json` (or pass `--t3-repo <path>` if `t3Repo` is not yet saved).
3. Handle the JSON result:
   - **`ok: true`**: Tell the user the new setup is live in `~/.t3-frontends/current/` and remind them to keep it (`t3-frontends keep`) within 30 seconds or roll back (`t3-frontends undo`).
   - **`kind: "same-place"`**, **`kind: "code-clash"`**, or **`kind: "build-failure"`**: Follow [`fix-clash.md`](./fix-clash.md).
   - **`kind: "unsafe-paths"`** or **`kind: "unapproved-commit"`**: Stop immediately and report the exact paths or commit mismatch. Never bypass safety checks.
   - **Withdrawn warning** in `warnings`: Tell the user which add-on was withdrawn and recommend turning it off with `t3-frontends off <name>`.
4. If the user does **not** confirm **Keep**, wait for rollback or run `t3-frontends undo`, then ask which part looked or behaved wrong before changing anything.
5. Note on the first run: if T3 Code is not yet pointed at `~/.t3-frontends/current`, tell the user to select that real folder once via **View → Use Custom Frontend…** in T3 Code. Never symlink `current/`.
