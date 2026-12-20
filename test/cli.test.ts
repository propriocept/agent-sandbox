import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { LAUNCHER_FAILED, LauncherError, main, parseRequest, prepare, takeFlag, UsageError } from "../src/cli.ts";
import { homeProblem } from "../src/home.ts";
import { PROBE_CANNOT } from "../src/probe.ts";
import { quote, quoteAll, split, SplitError } from "../src/shell.ts";

function layout(): { root: string; home: string; checkout: string; run: string } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "cli-")));
  mkdirSync(path.join(root, "home", "app", ".git"), { recursive: true });
  mkdirSync(path.join(root, "run"));
  return { root, home: path.join(root, "home"), checkout: path.join(root, "home", "app"), run: path.join(root, "run") };
}

/** A home no layout is inside. */
const ELSEWHERE = "/nonexistent-home";
const atElsewhere = () => ELSEWHERE;

test("a run request fills the profile's slots and keeps the command after --", () => {
  const { root, checkout, run } = layout();

  const request = parseRequest(
    ["--profile", "builder", "--checkout", checkout, "--run-dir", run, "--tool-dir", root, "--mask", "K", "--env", "E", "--", "make", "--version"],
    { K: "secret" },
    ELSEWHERE,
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
    assert.throws(() => parseRequest([...args], {}, ELSEWHERE), UsageError);
  });
}

test("a run request denies the checkout's own worktrees, found in its .git, and takes none from the caller", () => {
  const { root, checkout, run } = layout();
  const record = path.join(checkout, ".git", "worktrees", "other");
  mkdirSync(record, { recursive: true });
  writeFileSync(path.join(record, "gitdir"), `${path.join(root, "other", ".git")}\n`);
  const args = ["--profile", "builder", "--checkout", checkout, "--run-dir", run];

  assert.deepEqual(parseRequest(args, {}, ELSEWHERE).slots.otherWorktrees, [path.join(root, "other")]);
  assert.throws(() => parseRequest([...args, "--other-worktree", root], {}, ELSEWHERE), UsageError);
  writeFileSync(path.join(record, "gitdir"), "");
  assert.throws(() => parseRequest(args, {}, ELSEWHERE), (error: Error) => error instanceof LauncherError && !(error instanceof UsageError));
});

/** A main working tree `main` in the layout's home with a linked worktree `w` beside it, made by hand as `git worktree add` makes it. */
function linkedLayout(): ReturnType<typeof layout> & { main: string; common: string; worktree: string } {
  const where = layout();
  const main = path.join(where.home, "main");
  const common = path.join(main, ".git");
  const worktree = path.join(where.home, "w");
  const admin = path.join(common, "worktrees", "w");
  mkdirSync(admin, { recursive: true });
  mkdirSync(worktree);
  writeFileSync(path.join(worktree, ".git"), `gitdir: ${admin}\n`);
  writeFileSync(path.join(admin, "gitdir"), `${path.join(worktree, ".git")}\n`);
  writeFileSync(path.join(admin, "commondir"), "../..\n");
  return { ...where, main, common, worktree };
}

test("a run request on a linked worktree finds its common Git folder, main working tree and the other worktrees", () => {
  const { run, main, common, worktree, checkout } = linkedLayout();
  // The layout's own checkout becomes another worktree of `main`.
  const other = path.join(common, "worktrees", "app");
  mkdirSync(other);
  writeFileSync(path.join(other, "gitdir"), `${path.join(checkout, ".git")}\n`);

  const request = parseRequest(["--profile", "builder", "--checkout", worktree, "--run-dir", run, "--tool-dir", run, "--", "true"], {}, ELSEWHERE);

  assert.deepEqual(request.slots.otherWorktrees, [checkout]);
  assert.deepEqual(request.slots.linked, { commonDir: common, mainWorktree: main, adminDir: path.join(common, "worktrees", "w"), otherAdminDirs: [other] });
});

test("a linked worktree whose records disagree, or whose layout the profile cannot express, is the launcher's failure", () => {
  const { run, main, common, worktree } = linkedLayout();
  const args = ["--profile", "builder", "--checkout", worktree, "--run-dir", run];
  const launcherFailure = (expected: RegExp) => (error: Error) => error instanceof LauncherError && !(error instanceof UsageError) && expected.test(error.message);

  assert.throws(() => parseRequest([...args, "--tool-dir", main], {}, ELSEWHERE), launcherFailure(/^--tool-dir .* is or holds the main working tree /));
  writeFileSync(path.join(common, "worktrees", "w", "gitdir"), "/elsewhere/.git\n");
  assert.throws(() => parseRequest(args, {}, ELSEWHERE), launcherFailure(/gitdir names \/elsewhere\/\.git, not /));
});

test("a request naming the home as a tool folder is a usage error naming it", () => {
  const { home, checkout, run } = layout();

  assert.throws(
    () => parseRequest(["--profile", "builder", "--checkout", checkout, "--run-dir", run, "--tool-dir", home], {}, home),
    { message: `--tool-dir ${home} is the home, a folder above it or /` },
  );
});

test("a run request keeps the profile binding it expects, and refuses one that is not a sha256", () => {
  const { checkout, run } = layout();
  const binding = `sha256:${"0a".repeat(32)}`;
  const args = (expect: string) => ["--profile", "builder", "--checkout", checkout, "--run-dir", run, "--expect-profile", expect, "--", "true"];

  assert.equal(parseRequest(args(binding), {}, ELSEWHERE).expectProfile, binding);
  assert.equal(parseRequest(args(binding).filter((arg) => arg !== "--expect-profile" && arg !== binding), {}, ELSEWHERE).expectProfile, undefined);
  assert.throws(() => parseRequest(args("0a".repeat(32)), {}, ELSEWHERE), { message: `--expect-profile ${"0a".repeat(32)} is not sha256: and 64 hex digits` });
});

test("$HOME may be unset or name the user's home, through links; any other folder is refused, naming both", () => {
  const { root, home } = layout();
  const link = path.join(root, "link");
  symlinkSync(home, link);

  assert.equal(homeProblem(undefined, home), undefined);
  assert.equal(homeProblem("", home), undefined);
  assert.equal(homeProblem(home, home), undefined);
  assert.equal(homeProblem(link, home), undefined);
  assert.equal(homeProblem(root, home), `$HOME is ${root}, not the user's home ${home}`);
  assert.equal(homeProblem("/does/not/exist", home), `$HOME /does/not/exist does not exist; the user's home is ${home}`);
});

test("a home that cannot be read is the launcher's failure before the request is read", () => {
  const failing = () => {
    throw new LauncherError("$HOME is /x, not the user's home /y");
  };

  assert.throws(() => prepare(["--profile", "builder"], {}, "darwin", failing), { message: "$HOME is /x, not the user's home /y" });
});

test("preparing a run makes the run folder's home, temp folder and cache", () => {
  const { checkout, run } = layout();

  const request = prepare(["--profile", "builder", "--checkout", checkout, "--run-dir", run, "--", "true"], {}, "darwin", atElsewhere);

  assert.deepEqual(request.command, ["true"]);
  for (const folder of ["home", "tmp", "cache"]) assert.ok(existsSync(path.join(run, folder)), folder);
});

test("a run folder whose home cannot be made is the launcher's failure, naming it", () => {
  const { checkout, run } = layout();
  writeFileSync(path.join(run, "home"), "");

  assert.throws(
    () => prepare(["--profile", "builder", "--checkout", checkout, "--run-dir", run, "--", "true"], {}, "darwin", atElsewhere),
    (error: unknown) => error instanceof LauncherError && !(error instanceof UsageError) && error.message.startsWith(`cannot make ${path.join(run, "home")}: `),
  );
});

test("a request with no command is a usage error", () => {
  const { checkout, run } = layout();

  assert.throws(
    () => prepare(["--profile", "builder", "--checkout", checkout, "--run-dir", run], {}, "darwin", atElsewhere),
    (error: unknown) => error instanceof UsageError && error.message === "no command after --",
  );
});

test("a platform other than macOS is the launcher's failure before the request is read", () => {
  assert.throws(() => prepare([], {}, "linux", atElsewhere), (error: unknown) => error instanceof LauncherError && error.message === "agent-sandbox runs on macOS only, not on linux");
});

test("a flag is taken from the options, never from the command after --", () => {
  assert.deepEqual(takeFlag(["--json", "--profile", "builder"], "--json"), { present: true, rest: ["--profile", "builder"] });
  assert.deepEqual(takeFlag(["--profile", "builder"], "--json"), { present: false, rest: ["--profile", "builder"] });
  assert.deepEqual(takeFlag(["--profile", "builder", "--", "echo", "--json"], "--json"), {
    present: false,
    rest: ["--profile", "builder", "--", "echo", "--json"],
  });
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

test("a run whose launcher fails with anything at all exits 125 with one line on stderr", { skip: process.platform === "darwin" ? false : "the platform check fails first elsewhere" }, async (t) => {
  const { checkout, run } = layout();
  const errors = t.mock.method(console, "error", () => {});
  const unexpected = () => {
    throw new TypeError("something unforeseen");
  };

  const code = await main(["run", "--profile", "builder", "--checkout", checkout, "--run-dir", run, "--", "true"], unexpected);

  assert.equal(code, LAUNCHER_FAILED);
  assert.deepEqual(
    errors.mock.calls.map((call) => call.arguments),
    [["agent-sandbox run: something unforeseen"]],
  );
});

test("a probe that fails with anything at all exits 2, never 1, with one line on stderr", { skip: process.platform === "darwin" ? false : "the platform check fails first elsewhere" }, async (t) => {
  const { checkout } = layout();
  const errors = t.mock.method(console, "error", () => {});
  const unexpected = () => {
    throw new TypeError("something unforeseen");
  };

  const code = await main(["probe", "--profile", "builder", "--checkout", checkout], unexpected);

  assert.equal(code, PROBE_CANNOT);
  assert.deepEqual(
    errors.mock.calls.map((call) => call.arguments),
    [["agent-sandbox probe: something unforeseen"]],
  );
});

test("a run whose checkout's worktree records cannot be looked at exits 125, not 1", { skip: process.platform !== "darwin" ? "the platform check fails first elsewhere" : process.getuid?.() === 0 ? "root reads any folder" : false }, async (t) => {
  const { root, checkout, run } = layout();
  const records = path.join(checkout, ".git", "worktrees");
  mkdirSync(path.join(records, "w"), { recursive: true });
  writeFileSync(path.join(records, "w", "gitdir"), `${path.join(root, "w", ".git")}\n`);
  chmodSync(records, 0o444);
  t.after(() => chmodSync(records, 0o755));
  const errors = t.mock.method(console, "error", () => {});

  const code = await main(["run", "--profile", "builder", "--checkout", checkout, "--run-dir", run, "--", "true"], atElsewhere);

  assert.equal(code, LAUNCHER_FAILED);
  assert.equal(errors.mock.callCount(), 1);
  assert.match(String(errors.mock.calls[0]?.arguments[0]), /^agent-sandbox run: cannot read .*\/w: /);
});
