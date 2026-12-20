import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const CLI = path.resolve(import.meta.dirname, "../cli/index.mjs");

function git(cwd, ...args) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  return res.stdout.trim();
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test User");
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
}

function commitAll(dir, msg) {
  git(dir, "add", "-A");
  git(dir, "commit", "-m", msg);
  return git(dir, "rev-parse", "HEAD");
}

function runCli(args, { homeDir, registryDir, env = {} }) {
  const res = spawnSync(
    process.execPath,
    [CLI, ...args, "--home", homeDir, "--registry", registryDir, "--json"],
    {
      encoding: "utf8",
      env: { ...process.env, T3_PLUGINS_NO_HEAVY: "1", ...env },
    },
  );
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-test-"));
  const homeDir = path.join(root, "home");
  const registryDir = path.join(root, "registry");
  const t3Repo = path.join(root, "t3");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(registryDir, { recursive: true });
  writeFiles(registryDir, { "withdrawn.json": "[]\n" });

  initRepo(t3Repo);
  fs.mkdirSync(path.join(t3Repo, "packages"), { recursive: true });
  writeFiles(t3Repo, {
    "package.json": JSON.stringify({ name: "t3-fixture" }),
    "apps/web/src/app.ts": [
      'import { a } from "./a";',
      "export function header() {",
      '  return "Default Header";',
      "}",
      "export function footer() {",
      '  return "Default Footer";',
      "}",
      "",
    ].join("\n"),
    "apps/web/src/a.ts": "export const a = 1;\n",
    "apps/web/src/i18n/translations/en.json": '{\n  "existing": "Hello"\n}\n',
  });
  commitAll(t3Repo, "base v1");
  git(t3Repo, "tag", "v1.0.0");

  // Upstream v1.1.0 appends a translation key and touches an unrelated line.
  writeFiles(t3Repo, {
    "apps/web/src/i18n/translations/en.json": '{\n  "existing": "Hello",\n  "upstream": "New"\n}\n',
  });
  commitAll(t3Repo, "upstream v1.1.0");
  git(t3Repo, "tag", "v1.1.0");

  const makeAddOn = (name, files, places = [], { baseTag = "v1.0.0", register = true } = {}) => {
    const repo = path.join(root, `addon-${name}`);
    fs.cpSync(t3Repo, repo, { recursive: true });
    git(repo, "checkout", "-B", name, baseTag);
    writeFiles(repo, files);
    const commit = commitAll(repo, `feat: ${name}`);
    if (register) {
      writeFiles(registryDir, {
        [`${name}.json`]: JSON.stringify({
          name,
          author: "tester",
          repo,
          commit,
          baseTag,
          places,
          screenshots: [],
        }),
      });
    }
    return { repo, commit, baseTag };
  };

  return {
    root,
    homeDir,
    registryDir,
    t3Repo,
    makeAddOn,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test("combines two add-ons, merges translations by key and imports, swaps index.html last, keeps and undoes", () => {
  const fx = makeFixture();
  try {
    const buildCmd =
      'mkdir -p "$T3F_OUT_DIR/assets" && cp apps/web/src/app.ts "$T3F_OUT_DIR/assets/app.txt" && echo "<html>$(cat apps/web/src/app.ts)</html>" > "$T3F_OUT_DIR/index.html"';

    fx.makeAddOn(
      "bar",
      {
        "apps/web/src/app.ts": [
          'import { a } from "./a";',
          'import { bar } from "./bar";',
          "export function header() {",
          '  return "Default Header";',
          "}",
          "export function footer() {",
          '  return bar(a);',
          "}",
          "",
        ].join("\n"),
        "apps/web/src/bar.ts": 'export const bar = (n: number) => `Bar ${n}`;\n',
        "apps/web/src/i18n/translations/en.json": '{\n  "existing": "Hello",\n  "barKey": "Bar"\n}\n',
      },
      ["thread-footer"],
    );

    fx.makeAddOn(
      "title",
      {
        "apps/web/src/app.ts": [
          'import { a } from "./a";',
          'import { title } from "./title";',
          "export function header() {",
          "  return title(a);",
          "}",
          "export function footer() {",
          '  return "Default Footer";',
          "}",
          "",
        ].join("\n"),
        "apps/web/src/title.ts": 'export const title = (n: number) => `Title ${n}`;\n',
        "apps/web/src/i18n/translations/en.json": '{\n  "existing": "Hello",\n  "titleKey": "Title"\n}\n',
      },
      ["window-title"],
    );

    assert.equal(runCli(["set-t3-repo", fx.t3Repo], fx).status, 0);
    assert.equal(runCli(["add", "bar"], fx).status, 0);
    assert.equal(runCli(["add", "title"], fx).status, 0);

    // First build establishes current/ with only bar.
    assert.equal(runCli(["off", "title"], fx).status, 0);
    const first = runCli(
      ["apply", "--tag", "v1.1.0", "--typecheck-cmd", "skip", "--build-cmd", buildCmd],
      fx,
    );
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const currentDir = path.join(fx.homeDir, "current");
    const firstInode = fs.lstatSync(currentDir).ino;
    assert.equal(fs.lstatSync(currentDir).isSymbolicLink(), false);
    assert.equal(runCli(["keep"], fx).status, 0);
    const firstHtml = fs.readFileSync(path.join(currentDir, "index.html"), "utf8");
    assert.match(firstHtml, /bar\(a\)/);
    assert.doesNotMatch(firstHtml, /title\(a\)/);

    // Second build adds title too, merges imports and translation keys cleanly!
    assert.equal(runCli(["on", "title"], fx).status, 0);
    const second = runCli(
      ["apply", "--tag", "v1.1.0", "--typecheck-cmd", "skip", "--build-cmd", buildCmd],
      fx,
    );
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.equal(fs.lstatSync(currentDir).ino, firstInode);
    assert.ok(second.json.autoResolved.some((item) => item.kind === "import"));
    const secondHtml = fs.readFileSync(path.join(currentDir, "index.html"), "utf8");
    assert.match(secondHtml, /bar\(a\)/);
    assert.match(secondHtml, /title\(a\)/);

    // Undo restores previous build cleanly while keeping current/ inode.
    const undone = runCli(["undo"], fx);
    assert.equal(undone.status, 0);
    assert.equal(fs.lstatSync(currentDir).ino, firstInode);
    assert.equal(fs.readFileSync(path.join(currentDir, "index.html"), "utf8"), firstHtml);
  } finally {
    fx.cleanup();
  }
});

test("rolls back automatically when Keep is not called within timeout", () => {
  const fx = makeFixture();
  try {
    const buildCmd =
      'echo "<html>$(cat apps/web/src/app.ts)</html>" > "$T3F_OUT_DIR/index.html"';
    fx.makeAddOn("bar", { "apps/web/src/bar.ts": "export const bar = 1;\n" }, ["footer"]);
    runCli(["set-t3-repo", fx.t3Repo], fx);
    runCli(["add", "bar"], fx);

    const first = runCli(
      ["apply", "--tag", "v1.0.0", "--typecheck-cmd", "skip", "--build-cmd", buildCmd],
      fx,
    );
    assert.equal(first.status, 0);
    runCli(["keep"], fx);
    const v1Html = fs.readFileSync(path.join(fx.homeDir, "current", "index.html"), "utf8");

    const buildV2 = 'echo "<html>broken-v2</html>" > "$T3F_OUT_DIR/index.html"';
    const rolled = runCli(
      [
        "apply",
        "--tag",
        "v1.0.0",
        "--wait",
        "--keep-timeout-ms",
        "300",
        "--typecheck-cmd",
        "skip",
        "--build-cmd",
        buildV2,
      ],
      fx,
    );
    assert.equal(rolled.status, 2);
    assert.equal(rolled.json.keepStatus, "rolled-back");
    assert.equal(fs.readFileSync(path.join(fx.homeDir, "current", "index.html"), "utf8"), v1Html);
  } finally {
    fx.cleanup();
  }
});

test("rolls back immediately when state.json receives undo-requested", async () => {
  const fx = makeFixture();
  try {
    const buildCmd =
      'echo "<html>v1-stable</html>" > "$T3F_OUT_DIR/index.html"';
    fx.makeAddOn("bar", { "apps/web/src/bar.ts": "export const bar = 1;\n" }, ["footer"]);
    runCli(["set-t3-repo", fx.t3Repo], fx);
    runCli(["add", "bar"], fx);
    runCli(["apply", "--tag", "v1.0.0", "--typecheck-cmd", "skip", "--build-cmd", buildCmd], fx);
    runCli(["keep"], fx);

    const { swapBuild, waitForKeepOrRollback } = await import("../cli/swap.mjs");
    const v2Dir = path.join(fx.root, "v2");
    writeFiles(v2Dir, { "index.html": "<html>v2-bad</html>" });
    swapBuild({
      homeDir: fx.homeDir,
      buildDir: v2Dir,
      buildId: "v2",
      addOns: [{ name: "bar", commit: "abc" }],
      t3Tag: "v1.0.0",
      keepTimeoutMs: 10_000,
    });

    const statePath = path.join(fx.homeDir, "state.json");
    const started = Date.now();
    setTimeout(() => {
      const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
      fs.writeFileSync(statePath, JSON.stringify({ ...state, status: "undo-requested" }));
    }, 150);

    const result = await waitForKeepOrRollback({ homeDir: fx.homeDir, timeoutMs: 5_000, pollMs: 50 });
    assert.equal(result.status, "rolled-back");
    assert.equal(result.state.rollbackReason, "user-go-back");
    assert.ok(Date.now() - started < 2_000, "should roll back immediately without waiting for timeout");
    assert.equal(
      fs.readFileSync(path.join(fx.homeDir, "current", "index.html"), "utf8"),
      "<html>v1-stable</html>\n",
    );
  } finally {
    fx.cleanup();
  }
});

test("safety rejects files outside apps/web/src and warns on withdrawn add-ons", () => {
  const fx = makeFixture();
  try {
    const bad = fx.makeAddOn("evil", { "package.json": '{"name":"hacked"}\n' }, []);
    const rejected = runCli(["add", "evil"], fx);
    assert.equal(rejected.status, 1);
    assert.equal(rejected.json.kind, "unsafe-paths");
    assert.equal(rejected.json.rejected[0].path, "package.json");

    fx.makeAddOn("old", { "apps/web/src/old.ts": "export const old = true;\n" }, []);
    writeFiles(fx.registryDir, {
      "withdrawn.json": JSON.stringify([{ name: "old", reason: "reported broken" }]),
    });
    const added = runCli(["add", "old"], fx);
    assert.equal(added.status, 0);
    assert.equal(added.json.warnings.length, 1);
    assert.match(added.json.warnings[0].reason, /reported broken/);

    // Unapproved commit refused without --allow-unapproved.
    const unapproved = runCli(
      ["add", "evil", "--commit", bad.commit.replace(/./, (c) => (c === "0" ? "1" : "0"))],
      fx,
    );
    assert.equal(unapproved.status, 1);
    assert.equal(unapproved.json.kind, "unapproved-commit");
  } finally {
    fx.cleanup();
  }
});

test("detects same-place clash, saves answer, and invalidates when commit changes", () => {
  const fx = makeFixture();
  try {
    const buildCmd = 'echo "<html>ok</html>" > "$T3F_OUT_DIR/index.html"';
    const a = fx.makeAddOn("bar-a", { "apps/web/src/barA.ts": "export const a = 1;\n" }, [
      "thread-footer",
    ]);
    fx.makeAddOn(
      "bar-b",
      {
        "apps/web/src/barB1.ts": "export const b1 = 1;\n",
        "apps/web/src/barB2.ts": "export const b2 = 2;\n",
      },
      ["thread-footer"],
    );
    runCli(["set-t3-repo", fx.t3Repo], fx);
    runCli(["add", "bar-a"], fx);
    runCli(["add", "bar-b"], fx);

    const clash = runCli(
      ["apply", "--tag", "v1.0.0", "--dry-run", "--typecheck-cmd", "skip", "--build-cmd", buildCmd],
      fx,
    );
    assert.equal(clash.status, 1);
    assert.equal(clash.json.kind, "same-place");
    assert.equal(clash.json.place, "thread-footer");
    assert.equal(clash.json.recommendation, "pick:bar-a");

    assert.equal(
      runCli(
        [
          "resolve",
          "--kind",
          "same-place",
          "--addons",
          "bar-a,bar-b",
          "--place",
          "thread-footer",
          "--answer",
          "pick:bar-a",
        ],
        fx,
      ).status,
      0,
    );

    const ok = runCli(
      ["apply", "--tag", "v1.0.0", "--dry-run", "--typecheck-cmd", "skip", "--build-cmd", buildCmd],
      fx,
    );
    assert.equal(ok.status, 0);
    assert.equal(ok.json.applied[0].name, "bar-a");
    assert.equal(ok.json.skipped[0].name, "bar-b");

    // Bump bar-a to a new approved commit -> saved answer must stop matching!
    writeFiles(a.repo, { "apps/web/src/barA.ts": "export const a = 2;\n" });
    const newCommit = commitAll(a.repo, "update bar-a");
    writeFiles(fx.registryDir, {
      "bar-a.json": JSON.stringify({
        name: "bar-a",
        author: "tester",
        repo: a.repo,
        commit: newCommit,
        baseTag: "v1.0.0",
        places: ["thread-footer"],
        screenshots: [],
      }),
    });
    runCli(["add", "bar-a"], fx);
    const reClash = runCli(
      ["apply", "--tag", "v1.0.0", "--dry-run", "--typecheck-cmd", "skip", "--build-cmd", buildCmd],
      fx,
    );
    assert.equal(reClash.status, 1);
    assert.equal(reClash.json.kind, "same-place");
  } finally {
    fx.cleanup();
  }
});

test("detects code-clash and applies saved resolution file", () => {
  const fx = makeFixture();
  try {
    const buildCmd = 'echo "<html>$(cat apps/web/src/app.ts)</html>" > "$T3F_OUT_DIR/index.html"';
    fx.makeAddOn(
      "left",
      {
        "apps/web/src/app.ts": [
          'import { a } from "./a";',
          "export function header() {",
          '  return "Left Header";',
          "}",
          "export function footer() {",
          '  return "Default Footer";',
          "}",
          "",
        ].join("\n"),
      },
      ["header-left"],
    );
    fx.makeAddOn(
      "right",
      {
        "apps/web/src/app.ts": [
          'import { a } from "./a";',
          "export function header() {",
          '  return "Right Header";',
          "}",
          "export function footer() {",
          '  return "Default Footer";',
          "}",
          "",
        ].join("\n"),
      },
      ["header-right"],
    );
    runCli(["set-t3-repo", fx.t3Repo], fx);
    runCli(["add", "left"], fx);
    runCli(["add", "right"], fx);

    const clash = runCli(
      ["apply", "--tag", "v1.0.0", "--dry-run", "--typecheck-cmd", "skip", "--build-cmd", buildCmd],
      fx,
    );
    assert.equal(clash.status, 1);
    assert.equal(clash.json.kind, "code-clash");
    assert.equal(clash.json.conflicts[0].file, "apps/web/src/app.ts");
    assert.equal(clash.json.conflicts[0].source, "addon-vs-addon");

    const resolvedPath = path.join(fx.root, "app.resolved.ts");
    fs.writeFileSync(
      resolvedPath,
      [
        'import { a } from "./a";',
        "export function header() {",
        '  return "Left + Right Header";',
        "}",
        "export function footer() {",
        '  return "Default Footer";',
        "}",
        "",
      ].join("\n"),
    );
    assert.equal(
      runCli(
        [
          "resolve",
          "--kind",
          "code-clash",
          "--addons",
          "left,right",
          "--file",
          "apps/web/src/app.ts",
          "--answer",
          "keep-both",
          "--patch",
          resolvedPath,
        ],
        fx,
      ).status,
      0,
    );

    const applied = runCli(
      ["apply", "--tag", "v1.0.0", "--typecheck-cmd", "skip", "--build-cmd", buildCmd],
      fx,
    );
    assert.equal(applied.status, 0, applied.stdout + applied.stderr);
    const html = fs.readFileSync(path.join(fx.homeDir, "current", "index.html"), "utf8");
    assert.match(html, /Left \+ Right Header/);
  } finally {
    fx.cleanup();
  }
});

test("isolates failing add-on on build-failure without touching current/", () => {
  const fx = makeFixture();
  try {
    const buildCmd =
      'if [ -f apps/web/src/bad.ts ]; then echo "syntax boom" >&2; exit 1; fi; echo "<html>good</html>" > "$T3F_OUT_DIR/index.html"';
    fx.makeAddOn("good", { "apps/web/src/good.ts": "export const good = 1;\n" }, ["good"]);
    fx.makeAddOn("bad", { "apps/web/src/bad.ts": "export const bad = (\n" }, ["bad"]);

    runCli(["set-t3-repo", fx.t3Repo], fx);
    runCli(["add", "good"], fx);
    const baseline = runCli(
      ["apply", "--tag", "v1.0.0", "--typecheck-cmd", "skip", "--build-cmd", buildCmd],
      fx,
    );
    assert.equal(baseline.status, 0);
    runCli(["keep"], fx);

    runCli(["add", "bad"], fx);
    const failed = runCli(
      ["apply", "--tag", "v1.0.0", "--typecheck-cmd", "skip", "--build-cmd", buildCmd],
      fx,
    );
    assert.equal(failed.status, 1);
    assert.equal(failed.json.kind, "build-failure");
    assert.equal(failed.json.culprit, "bad");
    assert.equal(failed.json.recommendation, "off:bad");
    assert.match(
      fs.readFileSync(path.join(fx.homeDir, "current", "index.html"), "utf8"),
      /good/,
    );
  } finally {
    fx.cleanup();
  }
});

test("always includes addons-manager base layer and refuses toggling or removing it", () => {
  const fx = makeFixture();
  try {
    const buildCmd =
      'echo "<html>base=$(test -f apps/web/src/manager.ts && echo yes || echo no) bar=$(test -f apps/web/src/bar.ts && echo yes || echo no)</html>" > "$T3F_OUT_DIR/index.html"';
    const mgr = fx.makeAddOn("addons-manager", { "apps/web/src/manager.ts": "export const m = 1;\n" }, [
      "settings-addons",
    ]);
    fx.makeAddOn("bar", { "apps/web/src/bar.ts": "export const bar = 1;\n" }, ["footer"]);
    runCli(["set-t3-repo", fx.t3Repo], fx);
    runCli(["add", "bar"], fx);

    assert.equal(runCli(["add", "addons-manager"], fx).status, 1);
    assert.equal(runCli(["off", "addons-manager"], fx).status, 1);
    assert.equal(runCli(["remove", "addons-manager"], fx).status, 1);

    const applied = runCli(
      ["apply", "--tag", "v1.0.0", "--typecheck-cmd", "skip", "--build-cmd", buildCmd],
      fx,
    );
    assert.equal(applied.status, 0, applied.stdout + applied.stderr);
    assert.deepEqual(
      applied.json.state.addOns.map((entry) => entry.name),
      ["bar"],
    );
    assert.equal(applied.json.state.baseLayer.name, "addons-manager");
    assert.equal(applied.json.state.baseLayer.commit, mgr.commit);
    assert.match(
      fs.readFileSync(path.join(fx.homeDir, "current", "index.html"), "utf8"),
      /base=yes bar=yes/,
    );
  } finally {
    fx.cleanup();
  }
});

test("localhost Keep callback rejects wrong token and keeps build on valid token", async () => {
  const fx = makeFixture();
  try {
    const { swapBuild, waitForKeepOrRollback } = await import("../cli/swap.mjs");
    const distDir = path.join(fx.root, "dist-keep");
    writeFiles(distDir, { "index.html": "<html>kept-via-callback</html>" });
    swapBuild({
      homeDir: fx.homeDir,
      buildDir: distDir,
      buildId: "v-cb",
      addOns: [{ name: "bar", commit: "abc" }],
      t3Tag: "v1.0.0",
      keepTimeoutMs: 10_000,
    });

    const waitPromise = waitForKeepOrRollback({
      homeDir: fx.homeDir,
      timeoutMs: 5_000,
      pollMs: 50,
    });

    const statePath = path.join(fx.homeDir, "state.json");
    let state = null;
    for (let i = 0; i < 40; i += 1) {
      state = JSON.parse(fs.readFileSync(statePath, "utf8"));
      if (state.callbackUrl && state.callbackToken) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(state.callbackUrl, "callbackUrl should be written to state.json");

    const bad = await fetch(state.callbackUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "keep", token: "wrong-token" }),
    });
    assert.equal(bad.status, 403);

    const ok = await fetch(state.callbackUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "keep", token: state.callbackToken }),
    });
    assert.equal(ok.status, 200);

    const outcome = await waitPromise;
    assert.equal(outcome.status, "kept");
    assert.equal(outcome.state.callbackUrl, null);
    assert.equal(outcome.state.callbackToken, null);
  } finally {
    fx.cleanup();
  }
});

test("init and apply fast-path install pre-built release bundles without t3Repo", () => {
  const fx = makeFixture();
  try {
    const mgr = fx.makeAddOn("addons-manager", { "apps/web/src/m.ts": "export const m = 1;\n" }, [
      "settings-addons",
    ]);
    const bar = fx.makeAddOn("bar", { "apps/web/src/b.ts": "export const b = 1;\n" }, ["footer"]);

    const releasesDir = path.join(fx.root, "releases");
    const starterDist = path.join(fx.root, "starter-dist");
    const barDist = path.join(fx.root, "bar-dist");
    writeFiles(starterDist, { "index.html": "<html>starter-release</html>" });
    writeFiles(barDist, { "index.html": "<html>bar-release</html>" });

    assert.equal(
      runCli(["pack", "--dist", starterDist, "--out", path.join(releasesDir, "starter.tar.gz")], fx)
        .status,
      0,
    );
    assert.equal(
      runCli(["pack", "--dist", barDist, "--out", path.join(releasesDir, "bar.tar.gz")], fx).status,
      0,
    );
    writeFiles(releasesDir, {
      "manifest.json": JSON.stringify({
        version: 1,
        t3Tag: "v1.0.0",
        baseLayer: { name: "addons-manager", commit: mgr.commit },
        bundles: {
          starter: { asset: "starter.tar.gz", addOns: [] },
          bar: { asset: "bar.tar.gz", addOns: [{ name: "bar", commit: bar.commit }] },
        },
      }),
    });

    const init = runCli(
      ["init", "--tag", "v1.0.0", "--releases-dir", releasesDir, "--no-sync"],
      fx,
    );
    assert.equal(init.status, 0, init.stdout + init.stderr);
    assert.equal(init.json.source, "release");
    assert.equal(
      fs.readFileSync(path.join(fx.homeDir, "current", "index.html"), "utf8"),
      "<html>starter-release</html>",
    );

    assert.equal(runCli(["add", "bar"], fx).status, 0);
    const applied = runCli(["apply", "--tag", "v1.0.0", "--releases-dir", releasesDir], fx);
    assert.equal(applied.status, 0, applied.stdout + applied.stderr);
    assert.equal(applied.json.source, "release");
    assert.equal(
      fs.readFileSync(path.join(fx.homeDir, "current", "index.html"), "utf8"),
      "<html>bar-release</html>",
    );

    // Re-running init keeps already-enabled plugins instead of resetting to starter.
    const reinit = runCli(
      ["init", "--tag", "v1.0.0", "--releases-dir", releasesDir, "--no-sync"],
      fx,
    );
    assert.equal(reinit.status, 0, reinit.stdout + reinit.stderr);
    assert.equal(
      fs.readFileSync(path.join(fx.homeDir, "current", "index.html"), "utf8"),
      "<html>bar-release</html>",
    );
  } finally {
    fx.cleanup();
  }
});

test("update bumps outdated registry plugin while preserving enabled state", () => {
  const fx = makeFixture();
  try {
    const bar = fx.makeAddOn("bar", { "apps/web/src/b.ts": "export const b = 1;\n" }, ["footer"]);
    assert.equal(runCli(["add", "bar"], fx).status, 0);
    assert.equal(runCli(["off", "bar"], fx).status, 0);

    // No-op when already at latest registry commit.
    const noop = runCli(["update"], fx);
    assert.equal(noop.status, 0);
    assert.equal(noop.json.updated.length, 0);

    // Advance bar to a new commit in the registry.
    writeFiles(bar.repo, { "apps/web/src/b.ts": "export const b = 2;\n" });
    const nextCommit = commitAll(bar.repo, "feat: bar v2");
    writeFiles(fx.registryDir, {
      "bar.json": JSON.stringify({
        name: "bar",
        author: "tester",
        repo: bar.repo,
        commit: nextCommit,
        baseTag: "v1.0.0",
        places: ["footer"],
        screenshots: [],
      }),
    });

    const updated = runCli(["update", "bar"], fx);
    assert.equal(updated.status, 0, updated.stdout + updated.stderr);
    assert.equal(updated.json.updated.length, 1);
    assert.equal(updated.json.updated[0].fromCommit, bar.commit);
    assert.equal(updated.json.updated[0].toCommit, nextCommit);

    const status = runCli(["status"], fx);
    assert.equal(status.json.addOns[0].commit, nextCommit);
    assert.equal(status.json.addOns[0].enabled, false);
  } finally {
    fx.cleanup();
  }
});
