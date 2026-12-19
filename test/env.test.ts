import assert from "node:assert/strict";
import { test } from "node:test";
import { commandEnv, envProblems } from "../src/env.ts";

const LAUNCHER = {
  PATH: "/usr/bin",
  LANG: "C",
  HOME: "/home/u",
  TMPDIR: "/var/t",
  GH_TOKEN: "gh",
  ANTHROPIC_API_KEY: "other",
  CLAUDE_CODE_OAUTH_TOKEN: "token",
  UV_INDEX_URL: "https://pypi.org/simple",
};

test("a command keeps the harmless variables and a home, temp folder and cache of the run's own", () => {
  assert.deepEqual(commandEnv(LAUNCHER, "/tmp/run"), {
    PATH: "/usr/bin",
    LANG: "C",
    HOME: "/tmp/run/home",
    TMPDIR: "/tmp/run/tmp",
    TMPPREFIX: "/tmp/run/tmp/zsh",
    XDG_CACHE_HOME: "/tmp/run/cache",
  });
});

test("a named variable and a masked one are copied, and no other secret", () => {
  const env = commandEnv(LAUNCHER, "/tmp/run", ["UV_INDEX_URL"], ["CLAUDE_CODE_OAUTH_TOKEN"]);

  assert.equal(env["UV_INDEX_URL"], "https://pypi.org/simple");
  assert.equal(env["CLAUDE_CODE_OAUTH_TOKEN"], "token");
  assert.equal(env["GH_TOKEN"], undefined);
  assert.equal(env["ANTHROPIC_API_KEY"], undefined);
});

test("a named variable the launcher does not have is left out", () => {
  assert.equal("NOPE" in commandEnv(LAUNCHER, "/tmp/run", ["NOPE"]), false);
});

test("names the launcher sets itself, a name both passed and masked, and an empty mask are refused", () => {
  assert.deepEqual(envProblems(LAUNCHER, ["HOME", "X"], ["TMPDIR", "X", "MISSING"]), [
    "HOME is set by the launcher",
    "TMPDIR is set by the launcher",
    "X is both passed and masked",
    "--mask X is not set in the launcher's environment",
    "--mask MISSING is not set in the launcher's environment",
  ]);
  assert.deepEqual(envProblems(LAUNCHER, ["GH_TOKEN"], ["CLAUDE_CODE_OAUTH_TOKEN"]), []);
});
