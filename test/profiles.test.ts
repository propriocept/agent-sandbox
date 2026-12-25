import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { builder as builderOn, homeOrAbove, isFolder, linkedProblems, linuxProblems, slotProblems, type Slots } from "../src/profiles.ts";

/** The builder on macOS; what differs on Linux has tests of its own. */
const builder = (slots: Slots) => builderOn(slots, "darwin");

const SLOTS: Slots = {
  home: "/home/u",
  checkout: "/home/u/src/app",
  runDir: "/tmp/run",
  toolDirs: ["/home/u/.local/share/claude/versions/2.1"],
  otherWorktrees: ["/home/u/src/app-other"],
  masks: ["CLAUDE_CODE_OAUTH_TOKEN"],
};

test("the builder fills every slot and adds no path of its own", () => {
  const { config } = builder(SLOTS);

  assert.deepEqual(config.filesystem, {
    denyRead: [
      "/home/u",
      "/home/u/src/app-other",
      "/home/u/src/app/.git/worktrees",
      "/**/.env",
      "/**/.env.*",
    ],
    allowRead: ["/home/u/src/app", "/tmp/run", "/home/u/.local/share/claude/versions/2.1"],
    allowWrite: ["/home/u/src/app", "/tmp/run"],
    denyWrite: ["/home/u/src/app/.git"],
  });
});

test("the builder reaches the model API, PyPI and GitHub's read hosts, through the filter", () => {
  const { network } = builder(SLOTS).config;

  assert.deepEqual(network.allowedDomains, [
    "api.anthropic.com",
    "pypi.org",
    "files.pythonhosted.org",
    "github.com",
    "api.github.com",
    "codeload.github.com",
    "objects.githubusercontent.com",
    "raw.githubusercontent.com",
  ]);
  assert.deepEqual(network.deniedDomains, []);
  assert.equal(network.refuseOpaqueTunnels, true);
  assert.equal(network.requireHostMatch, true);
  assert.deepEqual(network.tlsTerminate, {});
  assert.equal(typeof network.filterRequest, "function");
});

test("a masked variable is put back only for the model API, and the launcher's JAVA_TOOL_OPTIONS is left out", () => {
  const javaDenied = { name: "JAVA_TOOL_OPTIONS", mode: "deny" };
  assert.deepEqual(builder(SLOTS).config.credentials, {
    envVars: [javaDenied, { name: "CLAUDE_CODE_OAUTH_TOKEN", mode: "mask", injectHosts: ["api.anthropic.com"] }],
  });
  assert.deepEqual(builder({ ...SLOTS, masks: [] }).config.credentials, { envVars: [javaDenied] });
});

test("each build has a filter and a decision list of its own", () => {
  const one = builder(SLOTS);
  const two = builder(SLOTS);

  assert.notEqual(one.decisions, two.decisions);
  assert.notEqual(one.config.network.filterRequest, two.config.network.filterRequest);
});

for (const [folder, expected] of [
  ["/", true],
  ["/home", true],
  ["/home/", true],
  ["/home/u", true],
  ["/home/u/src", false],
  ["/home/user", false],
  ["/tmp", false],
] as const) {
  test(`${folder} is ${expected ? "" : "not "}the home or above it`, () => {
    assert.equal(homeOrAbove(folder, "/home/u"), expected);
  });
}

function realTemp(): string {
  return realpathSync(mkdtempSync(path.join(tmpdir(), "profiles-")));
}

test("slots on real folders with a checkout of its own have no problem", () => {
  const root = realTemp();
  mkdirSync(path.join(root, "app", ".git"), { recursive: true });
  mkdirSync(path.join(root, "run"));

  const slots = { ...SLOTS, home: "/nowhere", checkout: path.join(root, "app"), runDir: path.join(root, "run"), toolDirs: [root] };

  assert.deepEqual(slotProblems(slots), []);
});

test("the home, a folder above it and / are refused as any folder", () => {
  const root = realTemp();
  const home = path.join(root, "home");
  mkdirSync(path.join(home, ".git"), { recursive: true });

  const problems = slotProblems({ ...SLOTS, home, checkout: home, runDir: root, toolDirs: ["/"] });

  assert.deepEqual(problems, [
    `--checkout ${home} is the home, a folder above it or /`,
    `--run-dir ${root} is the home, a folder above it or /`,
    "--tool-dir / is the home, a folder above it or /",
  ]);
});

test("a linked worktree, whose .git is a file, may be a checkout; one with no .git is refused", () => {
  const root = realTemp();
  mkdirSync(path.join(root, "app"));
  mkdirSync(path.join(root, "bare"));
  writeFileSync(path.join(root, "app", ".git"), "gitdir: /elsewhere\n");
  mkdirSync(path.join(root, "run"));
  const slots = { ...SLOTS, home: "/nowhere", runDir: path.join(root, "run"), toolDirs: [] };

  assert.deepEqual(slotProblems({ ...slots, checkout: path.join(root, "app") }), []);
  assert.deepEqual(slotProblems({ ...slots, checkout: path.join(root, "bare") }), [`--checkout ${path.join(root, "bare")} has no .git folder or file`]);
});

const LINKED: Slots = {
  ...SLOTS,
  checkout: "/home/u/src/app-w",
  otherWorktrees: ["/home/u/src/app-other"],
  linked: {
    commonDir: "/home/u/src/app/.git",
    mainWorktree: "/home/u/src/app",
    adminDir: "/home/u/src/app/.git/worktrees/app-w",
    otherAdminDirs: ["/home/u/src/app/.git/worktrees/app-other"],
  },
};

test("for a linked worktree the builder denies the main working tree and the other admin folders, reads the common Git folder and writes none of it", () => {
  const { config } = builder(LINKED);

  assert.deepEqual(config.filesystem, {
    denyRead: [
      "/home/u",
      "/home/u/src/app-other",
      "/home/u/src/app",
      "/home/u/src/app/.git/worktrees/app-other",
      "/**/.env",
      "/**/.env.*",
    ],
    allowRead: ["/home/u/src/app-w", "/tmp/run", "/home/u/.local/share/claude/versions/2.1", "/home/u/src/app/.git"],
    allowWrite: ["/home/u/src/app-w", "/tmp/run"],
    denyWrite: ["/home/u/src/app-w/.git", "/home/u/src/app/.git"],
  });
});

const SECRETS = ["/home/u/.ssh", "/home/u/.claude"];

test("a plain checkout, and a linked worktree the profile can express, have no layout problem", () => {
  assert.deepEqual(linkedProblems(SLOTS, SECRETS), []);
  assert.deepEqual(linkedProblems(LINKED, SECRETS), []);
  // The checkout inside the main working tree is given back after the main working tree's deny.
  assert.deepEqual(linkedProblems({ ...LINKED, checkout: "/home/u/src/app/.worktrees/w" }, SECRETS), []);
});

test("a linked worktree's layout the profile cannot express is refused, naming why", () => {
  const at = (main: string, rest: Partial<Slots> = {}): Slots => ({
    ...LINKED,
    ...rest,
    linked: { commonDir: `${main}/.git`, mainWorktree: main, adminDir: `${main}/.git/worktrees/w`, otherAdminDirs: [] },
  });

  assert.deepEqual(linkedProblems(at("/home/u"), SECRETS), ["the main working tree /home/u is the home, a folder above it or /"]);
  assert.deepEqual(linkedProblems(at("/home/u/.claude/plugins/p"), SECRETS), [
    "the common Git folder /home/u/.claude/plugins/p/.git reaches the home's secret folder /home/u/.claude",
  ]);
  assert.deepEqual(linkedProblems(at("/home/u/src/app", { runDir: "/home/u/src", toolDirs: ["/home/u/src/app"] }), SECRETS), [
    "--run-dir /home/u/src is or holds the main working tree /home/u/src/app",
    "--tool-dir /home/u/src/app is or holds the main working tree /home/u/src/app",
  ]);
  assert.deepEqual(linkedProblems(at("/home/u/src/app/w/m", { checkout: "/home/u/src/app/w" }), SECRETS), [
    "--checkout /home/u/src/app/w is or holds the main working tree /home/u/src/app/w/m",
    "--checkout /home/u/src/app/w overlaps the common Git folder /home/u/src/app/w/m/.git",
  ]);
  assert.deepEqual(linkedProblems(at("/home/u/src/app", { checkout: "/home/u/src/app/.git/w" }), SECRETS), [
    "--checkout /home/u/src/app/.git/w overlaps the common Git folder /home/u/src/app/.git",
  ]);
});

test("a folder that cannot be looked at is not a folder, and no error", { skip: process.getuid?.() === 0 ? "root reads any folder" : false }, (t) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "profiles-")));
  const closed = path.join(root, "closed");
  mkdirSync(path.join(closed, "inside"), { recursive: true });
  chmodSync(closed, 0o000);
  t.after(() => chmodSync(closed, 0o755));

  assert.equal(isFolder(root), true);
  assert.equal(isFolder(path.join(closed, "inside")), false);
  assert.equal(isFolder(path.join(root, "missing")), false);
  writeFileSync(path.join(root, "file"), "");
  assert.equal(isFolder(path.join(root, "file")), false);
});

test("on Linux the .env denies start from each folder given back to be read, as the runtime skips one based at /", () => {
  const { denyRead } = builderOn(LINKED, "linux").config.filesystem;

  assert.deepEqual(denyRead.slice(4), [
    "/home/u/src/app-w/**/.env",
    "/home/u/src/app-w/**/.env.*",
    "/tmp/run/**/.env",
    "/tmp/run/**/.env.*",
    "/home/u/.local/share/claude/versions/2.1/**/.env",
    "/home/u/.local/share/claude/versions/2.1/**/.env.*",
    "/home/u/src/app/.git/**/.env",
    "/home/u/src/app/.git/**/.env.*",
  ]);
  assert.deepEqual(denyRead.slice(0, 4), builder(LINKED).config.filesystem.denyRead.slice(0, 4));
});

test("on Linux the runtime's programs are named by path, and the rest of the configuration is macOS's", () => {
  const { config } = builderOn(SLOTS, "linux");
  const { bwrapPath, socatPath, ripgrep, ...rest } = config;

  assert.deepEqual({ bwrapPath, socatPath, ripgrep }, { bwrapPath: "/usr/bin/bwrap", socatPath: "/usr/bin/socat", ripgrep: { command: "/usr/bin/rg" } });
  const mac = builder(SLOTS).config;
  assert.deepEqual(rest.credentials, mac.credentials);
  assert.deepEqual(rest.network.allowedDomains, mac.network.allowedDomains);
  assert.deepEqual({ ...rest.filesystem, denyRead: [] }, { ...mac.filesystem, denyRead: [] });
});

test("a folder with a character of a glob in its path is refused on Linux", () => {
  assert.deepEqual(linuxProblems(["/w/app", "/w/run-1"]), []);
  assert.deepEqual(linuxProblems(["/w/app", "/w/a[b]", "/w/x*"]), [
    "/w/a[b] has a character of a glob in its path, so its .env files cannot be denied on Linux",
    "/w/x* has a character of a glob in its path, so its .env files cannot be denied on Linux",
  ]);
});
