import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { builder, homeOrAbove, isFolder, slotProblems, type Slots } from "../src/profiles.ts";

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

test("a linked worktree, whose .git is a file, is refused as a checkout", () => {
  const root = realTemp();
  mkdirSync(path.join(root, "app"));
  writeFileSync(path.join(root, "app", ".git"), "gitdir: /elsewhere\n");
  mkdirSync(path.join(root, "run"));

  const problems = slotProblems({ ...SLOTS, home: "/nowhere", checkout: path.join(root, "app"), runDir: path.join(root, "run"), toolDirs: [] });

  assert.deepEqual(problems, [`--checkout ${path.join(root, "app")} has no .git folder of its own`]);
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
