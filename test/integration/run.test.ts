// `agent-sandbox run` starts the sandbox for real and runs a command in it, under a fake home.

import "./ci-only.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { quote } from "../../src/shell.ts";
import { HOME_SECRETS, layout, README_TEXT, runCli, SECRET } from "./helpers.ts";

test("a confined command exits with its own code and sees a placeholder for a masked variable", (t) => {
  const { home, checkout, run } = layout(t);

  const done = runCli(
    home,
    ["--profile", "builder", "--checkout", checkout, "--run-dir", run, "--mask", "TEST_MASKED", "--", "sh", "-c", 'printf %s "$TEST_MASKED"; exit 7'],
    { TEST_MASKED: SECRET },
  );

  assert.equal(done.status, 7, done.stderr);
  assert.notEqual(done.stdout, SECRET);
  assert.notEqual(done.stdout, "");
});

test("a confined command runs in the checkout with a home of the run's own and no other secret", (t) => {
  const { home, checkout, run } = layout(t);

  const done = runCli(home, ["--profile", "builder", "--checkout", checkout, "--run-dir", run, "--", "sh", "-c", 'pwd; echo "$HOME"; echo "${GH_TOKEN:-none}"'], {
    GH_TOKEN: SECRET,
  });

  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(done.stdout.trim().split("\n"), [checkout, path.join(run, "home"), "none"]);
});

test("a confined command can write its checkout and cannot write its .git or read the home", (t) => {
  const { home, checkout, run } = layout(t);
  const script = `touch made; touch .git/made; /bin/ls ${quote(home)} >/dev/null 2>&1 && echo read-home; true`;

  const done = runCli(home, ["--profile", "builder", "--checkout", checkout, "--run-dir", run, "--", "sh", "-c", script]);

  assert.equal(done.status, 0, done.stderr);
  assert.ok(existsSync(path.join(checkout, "made")));
  assert.ok(!existsSync(path.join(checkout, ".git", "made")));
  assert.ok(!done.stdout.includes("read-home"));
});

test("a confined command reads its checkout but no secret of the home, the other worktree, .git/worktrees or a .env", (t) => {
  const { home, checkout, otherWorktree, run } = layout(t);
  const denied = [
    ...HOME_SECRETS.map((file) => path.join(home, file)),
    path.join(otherWorktree, "notes.txt"),
    path.join(checkout, ".git", "worktrees", path.basename(otherWorktree), "HEAD"),
    path.join(checkout, ".env"),
    path.join(checkout, "sub", ".env.local"),
  ];
  // Each is there and readable from outside, so a refusal inside is the sandbox's.
  for (const file of denied) assert.ok(readFileSync(file, "utf8").length > 0, file);
  const script = [
    "/bin/cat README; echo",
    ...denied.map((file) => `/bin/cat ${quote(file)} >/dev/null 2>&1 && echo ${quote(`read ${file}`)}`),
    "true",
  ].join("; ");

  const done = runCli(home, ["--profile", "builder", "--checkout", checkout, "--run-dir", run, "--", "sh", "-c", script]);

  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(done.stdout.trim().split("\n"), [README_TEXT]);
});

test("a bad option is the launcher's failure, 125, with one line on stderr", (t) => {
  const { home } = layout(t);

  const done = runCli(home, ["--profile", "builder", "--checkout", "/", "--run-dir", "/tmp", "--", "true"]);

  assert.equal(done.status, 125);
  assert.equal(done.stderr.trim().split("\n").length, 1);
});
