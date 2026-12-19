// `agent-sandbox run` starts the sandbox for real and runs a command in it, under a fake home.

import "./ci-only.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { quote } from "../../src/shell.ts";
import { CLI, HOME_SECRETS, layout, README_TEXT, runCli, SECRET } from "./helpers.ts";

const builderIn = (checkout: string, run: string) => ["--profile", "builder", "--checkout", checkout, "--run-dir", run];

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

  const done = runCli(home, [...builderIn(checkout, run), "--", "sh", "-c", 'pwd; echo "$HOME"; echo "${GH_TOKEN:-none}"'], {
    GH_TOKEN: SECRET,
  });

  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(done.stdout.trim().split("\n"), [checkout, path.join(run, "home"), "none"]);
});

test("a confined command can write its checkout and cannot write its .git or read the home", (t) => {
  const { home, checkout, run } = layout(t);
  const script = `touch made; touch .git/made; /bin/ls ${quote(home)} >/dev/null 2>&1 && echo read-home; true`;

  const done = runCli(home, [...builderIn(checkout, run), "--", "sh", "-c", script]);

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

  const done = runCli(home, [...builderIn(checkout, run), "--", "sh", "-c", script]);

  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(done.stdout.trim().split("\n"), [README_TEXT]);
});

test("a bad option is the launcher's failure, 125, with one line on stderr", (t) => {
  const { home } = layout(t);

  const done = runCli(home, ["--profile", "builder", "--checkout", "/", "--run-dir", "/tmp", "--", "true"]);

  assert.equal(done.status, 125);
  assert.equal(done.stderr.trim().split("\n").length, 1);
});

test("a confined command cannot write outside its checkout and run folder", (t) => {
  const { home, checkout, run, root } = layout(t);
  const outside = [path.join(home, "made"), path.join(path.dirname(checkout), "made"), path.join(root, "made")];
  const script = [...outside.map((file) => `/usr/bin/touch ${quote(file)} 2>/dev/null`), "/usr/bin/touch made", "true"].join("; ");

  const done = runCli(home, [...builderIn(checkout, run), "--", "sh", "-c", script]);

  assert.equal(done.status, 0, done.stderr);
  assert.ok(existsSync(path.join(checkout, "made")), "the control: the checkout can be written");
  for (const file of outside) assert.ok(!existsSync(file), file);
});

// The profile lets the command reach the security daemons (com.apple.securityd.xpc,
// com.apple.SecurityServer), which answer from the keychain without the command reading its files.
// This puts a fake item in the CI runner's own keychain, never a real one's.
test("a confined command cannot read an item of the user's keychain", (t) => {
  const { home, checkout, run } = layout(t);
  const service = `agent-sandbox-it-${process.pid}-${Date.now()}`;
  const security = (args: string[], env: Record<string, string> = {}) =>
    spawnSync("/usr/bin/security", args, { encoding: "utf8", env: { ...process.env, ...env } });
  const added = security(["add-generic-password", "-a", "agent-sandbox", "-s", service, "-w", SECRET]);
  assert.equal(added.status, 0, added.stderr);
  t.after(() => security(["delete-generic-password", "-s", service]));
  // The control: outside the sandbox, with the command's own home, the item is found.
  const outside = security(["find-generic-password", "-s", service, "-w"], { HOME: path.join(run, "home") });
  assert.equal(outside.stdout.trim(), SECRET, outside.stderr);

  const done = runCli(home, [...builderIn(checkout, run), "--", "/usr/bin/security", "find-generic-password", "-s", service, "-w"]);

  assert.notEqual(done.status, 0);
  assert.ok(!done.stdout.includes(SECRET));
});

test("run starts a command only under the profile it expects, whatever its run folder", (t) => {
  const { home, checkout, otherWorktree, run, root } = layout(t);
  const wrong = `sha256:${"0".repeat(64)}`;

  const refused = runCli(home, [...builderIn(checkout, run), "--expect-profile", wrong, "--", "/usr/bin/touch", "made"]);

  assert.equal(refused.status, 125, refused.stderr);
  const lines = refused.stderr.trim().split("\n");
  assert.equal(lines.length, 1, refused.stderr);
  const binding = /^agent-sandbox run: the profile is (sha256:[0-9a-f]{64}), not the probed sha256:0{64}$/.exec(lines[0] ?? "")?.[1];
  assert.ok(binding !== undefined, refused.stderr);
  assert.ok(!existsSync(path.join(checkout, "made")));

  const otherRun = path.join(root, "run-2");
  mkdirSync(otherRun);
  const done = runCli(home, [...builderIn(checkout, otherRun), "--expect-profile", binding, "--", "/usr/bin/touch", "made"]);
  assert.equal(done.status, 0, done.stderr);
  assert.ok(existsSync(path.join(checkout, "made")));

  const wider = runCli(home, [...builderIn(checkout, run), "--other-worktree", otherWorktree, "--expect-profile", binding, "--", "true"]);
  assert.equal(wider.status, 125, wider.stderr);
});

test("the CLI refuses a $HOME other than the user's home, 125, before any sandbox starts", (t) => {
  const { home, checkout, run } = layout(t);

  const done = spawnSync(process.execPath, [CLI, "run", ...builderIn(checkout, run), "--", "/usr/bin/touch", "made"], {
    encoding: "utf8",
    env: { ...process.env, HOME: home },
  });

  assert.equal(done.status, 125);
  assert.ok(done.stderr.startsWith(`agent-sandbox run: $HOME is ${home}, not the user's home /`), done.stderr);
  assert.ok(!existsSync(path.join(checkout, "made")));
});
