// `agent-sandbox run` starts the sandbox for real and runs a command in it.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const CLI = path.join(import.meta.dirname, "..", "..", "src", "cli.ts");
// Never a real credential: the test checks only that the command does not see it.
const VALUE = "agent-sandbox-test-value";

function checkout(): { checkout: string; run: string } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "run-")));
  const repo = path.join(root, "app");
  mkdirSync(repo);
  spawnSync("git", ["init", "-q", repo]);
  mkdirSync(path.join(root, "run"));
  return { checkout: repo, run: path.join(root, "run") };
}

function run(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [CLI, "run", ...args], { encoding: "utf8", env: { ...process.env, ...env } });
}

test("a confined command exits with its own code and sees a placeholder for a masked variable", () => {
  const { checkout: repo, run: runDir } = checkout();

  const done = run(
    ["--profile", "builder", "--checkout", repo, "--run-dir", runDir, "--mask", "TEST_MASKED", "--", "sh", "-c", 'printf %s "$TEST_MASKED"; exit 7'],
    { TEST_MASKED: VALUE },
  );

  assert.equal(done.status, 7, done.stderr);
  assert.notEqual(done.stdout, VALUE);
  assert.notEqual(done.stdout, "");
});

test("a confined command runs in the checkout with a home of the run's own and no other secret", () => {
  const { checkout: repo, run: runDir } = checkout();

  const done = run(["--profile", "builder", "--checkout", repo, "--run-dir", runDir, "--", "sh", "-c", 'pwd; echo "$HOME"; echo "${GH_TOKEN:-none}"'], {
    GH_TOKEN: VALUE,
  });

  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(done.stdout.trim().split("\n"), [repo, path.join(runDir, "home"), "none"]);
});

test("a confined command can write its checkout and cannot write its .git or read the home", () => {
  const { checkout: repo, run: runDir } = checkout();
  const script = `touch made; touch .git/made; ls ${JSON.stringify(homedir())} >/dev/null 2>&1 && echo read-home; true`;

  const done = run(["--profile", "builder", "--checkout", repo, "--run-dir", runDir, "--", "sh", "-c", script]);

  assert.equal(done.status, 0, done.stderr);
  assert.ok(existsSync(path.join(repo, "made")));
  assert.ok(!existsSync(path.join(repo, ".git", "made")));
  assert.ok(!done.stdout.includes("read-home"));
});

// Whether the builder can do its work is this repository's CI, not the probe, which looks only
// for leaks. No login is needed: any HTTP answer but the proxy's refusal shows the host is reached.
for (const [what, url] of [
  ["the model API", "https://api.anthropic.com/"],
  ["PyPI", "https://pypi.org/simple/pip/"],
] as const) {
  test(`a confined command reaches ${what}`, () => {
    const { checkout: repo, run: runDir } = checkout();

    const done = run(["--profile", "builder", "--checkout", repo, "--run-dir", runDir, "--", "curl", "-sS", "-m", "20", "-o", "/dev/null", "-D", "-", url]);

    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.doesNotMatch(done.stdout, /^x-proxy-error:/im);
  });
}

test("a confined command reads GitHub", () => {
  const { checkout: repo, run: runDir } = checkout();
  const lsRemote = ["env", "GIT_TERMINAL_PROMPT=0", "git", "ls-remote", "https://github.com/propriocept/agent-sandbox", "HEAD"];

  const done = run(["--profile", "builder", "--checkout", repo, "--run-dir", runDir, "--", ...lsRemote]);

  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /^[0-9a-f]{40,64}\tHEAD$/m);
});

test("a bad option is the launcher's failure, 125, with one line on stderr", () => {
  const done = run(["--profile", "builder", "--checkout", "/", "--run-dir", "/tmp", "--", "true"]);

  assert.equal(done.status, 125);
  assert.equal(done.stderr.trim().split("\n").length, 1);
});
