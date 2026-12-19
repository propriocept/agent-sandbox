import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { LauncherError, parseRequest, prepare, UsageError } from "../src/cli.ts";
import { quote, quoteAll, split, SplitError } from "../src/shell.ts";

function layout(): { root: string; checkout: string; run: string } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "cli-")));
  mkdirSync(path.join(root, "app", ".git"), { recursive: true });
  mkdirSync(path.join(root, "run"));
  return { root, checkout: path.join(root, "app"), run: path.join(root, "run") };
}

test("a run request fills the profile's slots and keeps the command after --", () => {
  const { root, checkout, run } = layout();

  const request = parseRequest(
    ["--profile", "builder", "--checkout", checkout, "--run-dir", run, "--tool-dir", root, "--mask", "K", "--env", "E", "--", "make", "--version"],
    { K: "secret" },
  );

  assert.equal(request.slots.checkout, checkout);
  assert.equal(request.slots.runDir, run);
  assert.deepEqual(request.slots.toolDirs, [root]);
  assert.deepEqual(request.slots.masks, ["K"]);
  assert.deepEqual(request.names, ["E"]);
  assert.deepEqual(request.command, ["make", "--version"]);
});

for (const [why, args] of [
  ["no profile", ["--checkout", "/x", "--run-dir", "/y"]],
  ["an unknown profile", ["--profile", "everything", "--checkout", "/x", "--run-dir", "/y"]],
  ["an unknown option", ["--profile", "builder", "--allow-domain", "example.com"]],
  ["a missing folder", ["--profile", "builder", "--checkout", "/does/not/exist", "--run-dir", "/tmp"]],
] as const) {
  test(`a request with ${why} is a usage error`, () => {
    assert.throws(() => parseRequest([...args], {}), UsageError);
  });
}

test("a request naming the home as a tool folder is a usage error naming it", () => {
  const { checkout, run } = layout();
  const home = realpathSync(process.env["HOME"] ?? "/");

  assert.throws(
    () => parseRequest(["--profile", "builder", "--checkout", checkout, "--run-dir", run, "--tool-dir", home], {}),
    { message: `--tool-dir ${home} is the home, a folder above it or /` },
  );
});

test("preparing a run makes the run folder's home, temp folder and cache", () => {
  const { checkout, run } = layout();

  const request = prepare(["--profile", "builder", "--checkout", checkout, "--run-dir", run, "--", "true"], {}, "darwin");

  assert.deepEqual(request.command, ["true"]);
  for (const folder of ["home", "tmp", "cache"]) assert.ok(existsSync(path.join(run, folder)), folder);
});

test("a run folder whose home cannot be made is the launcher's failure, naming it", () => {
  const { checkout, run } = layout();
  writeFileSync(path.join(run, "home"), "");

  assert.throws(
    () => prepare(["--profile", "builder", "--checkout", checkout, "--run-dir", run, "--", "true"], {}, "darwin"),
    (error: unknown) => error instanceof LauncherError && !(error instanceof UsageError) && error.message.startsWith(`cannot make ${path.join(run, "home")}: `),
  );
});

test("a request with no command is a usage error", () => {
  const { checkout, run } = layout();

  assert.throws(
    () => prepare(["--profile", "builder", "--checkout", checkout, "--run-dir", run], {}, "darwin"),
    (error: unknown) => error instanceof UsageError && error.message === "no command after --",
  );
});

test("a platform other than macOS is the launcher's failure before the request is read", () => {
  assert.throws(() => prepare([], {}, "linux"), (error: unknown) => error instanceof LauncherError && error.message === "agent-sandbox runs on macOS only, not on linux");
});

test("a quoted word reads back as itself", () => {
  for (const word of ["plain", "", "a b", "it's", "$HOME", "a\nb", "--x=/y"]) {
    assert.deepEqual(split(quote(word)), [word]);
  }
  assert.equal(quoteAll(["ls", "-l", "a b"]), "ls -l 'a b'");
});

for (const [line, words] of [
  ["cat a  b", ["cat", "a", "b"]],
  ["echo 'a b' \"c d\"", ["echo", "a b", "c d"]],
  ['echo "a\\"b" "\\$x"', ["echo", 'a"b', "\\$x"]],
  ["echo a\\ b", ["echo", "a b"]],
  ["echo '' x", ["echo", "", "x"]],
  ["echo #x", ["echo", "#x"]],
  ["a'b'c", ["abc"]],
] as const) {
  test(`split reads ${JSON.stringify(line)} as shlex does`, () => {
    assert.deepEqual(split(line), words);
  });
}

test("split refuses an unclosed quote and a trailing backslash", () => {
  assert.throws(() => split("echo 'oops"), SplitError);
  assert.throws(() => split('echo "oops'), SplitError);
  assert.throws(() => split("echo \\"), SplitError);
});
