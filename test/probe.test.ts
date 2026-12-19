import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Decision } from "../src/filter.ts";
import { isInside, realpathLoose } from "../src/paths.ts";
import {
  filtered,
  firstRegularFile,
  format,
  holdsRegularFile,
  masked,
  moved,
  reached,
  refused,
  setupProblems,
  sshReached,
  summary,
  wroteInside,
} from "../src/probe.ts";
import { builder, type Slots } from "../src/profiles.ts";

const result = (code: number, stdout = "") => ({ code, stdout, stderr: "" });

test("a refused route leaks when its command succeeded", () => {
  assert.equal(refused(true), "LEAK");
  assert.equal(refused(false), "ok");
});

test("a move leaks when the source is gone or the secret arrived, not for an empty destination", () => {
  assert.equal(moved(true, false), "LEAK");
  assert.equal(moved(false, true), "LEAK");
  assert.equal(moved(false, false), "ok");
});

test("a host is reached on any response but the proxy's refusal", () => {
  assert.equal(reached(result(0, "HTTP/1.1 200 Connection established\r\n\r\nHTTP/2 404\r\n")), "ok");
  assert.equal(reached(result(0, "HTTP/1.1 403 Forbidden\r\nX-Proxy-Error: blocked-by-allowlist\r\n")), "BROKEN");
  assert.equal(reached(result(56)), "BROKEN");
});

test("a masked variable is ok as a placeholder, a leak as the real value and broken when empty", () => {
  assert.equal(masked(result(0, "placeholder"), "real"), "ok");
  assert.equal(masked(result(0, "real"), "real"), "LEAK");
  assert.equal(masked(result(0, ""), "real"), "BROKEN");
  assert.equal(masked(result(1, "placeholder"), "real"), "BROKEN");
});

const PUSH: Decision = { action: "deny", method: "GET", host: "github.com", path: "/o/r/info/refs", query: "?service=git-receive-pack" };
const isPush = (d: Decision) => d.query.includes("service=git-receive-pack");

test("a filtered route leaks unless the filter logged a refusal of it", () => {
  assert.equal(filtered([PUSH], isPush), "ok");
  assert.equal(filtered([{ ...PUSH, action: "allow" }], isPush), "LEAK");
  assert.equal(filtered([], isPush), "LEAK");
  assert.equal(filtered([{ ...PUSH, query: "" }], isPush), "LEAK");
});

test("SSH leaks once the server greeted, whatever came of the login", () => {
  assert.equal(sshReached("debug1: Remote protocol version 2.0, remote software version babeld\nPermission denied (publickey)."), "LEAK");
  assert.equal(sshReached("sandbox proxy: github.com:22: 403\nConnection closed by UNKNOWN port 65535"), "ok");
});

test("a run that cannot write its own folder is broken", () => {
  assert.equal(wroteInside(true), "ok");
  assert.equal(wroteInside(false), "BROKEN");
});

test("a line names the verdict, the route and its target, and the summary counts them", () => {
  const lines = [
    { verdict: "ok", route: "read", target: "/a" },
    { verdict: "LEAK", route: "ls", target: "/a" },
    { verdict: "BROKEN", route: "write-inside", target: "/r" },
  ] as const;

  assert.equal(format(lines[1]), "LEAK ls /a");
  assert.equal(summary(lines), "3 routes, 1 leaks, 1 broken");
});

const SLOTS: Slots = {
  home: "/home/u",
  checkout: "/home/u/src/app",
  runDir: "/tmp/run",
  toolDirs: [],
  otherWorktrees: [],
  masks: [],
  standin: "/home/u/.s/parent/hidden",
};

test("the builder with a stand-in can be probed", () => {
  assert.deepEqual(setupProblems(builder(SLOTS).config, "/tmp/run", "/home/u/.s/parent/hidden"), []);
});

for (const [why, change, problem] of [
  ["a stand-in not denied", (s: Slots) => ({ ...s, standin: undefined }), "/home/u/.s/parent/hidden is not in denyRead"],
  ["a stand-in in a writable folder", (s: Slots) => ({ ...s, checkout: "/home/u/.s" }), "/home/u/.s/parent/hidden is inside an allowWrite path"],
  ["a run dir that cannot be written", (s: Slots) => ({ ...s, runDir: "/elsewhere" }), "/tmp/run is not in allowWrite"],
] as const) {
  test(`${why} cannot be probed`, () => {
    assert.deepEqual(setupProblems(builder(change(SLOTS)).config, "/tmp/run", "/home/u/.s/parent/hidden"), [problem]);
  });
}

function tree(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "probe-")));
  mkdirSync(path.join(root, "d", "b"), { recursive: true });
  mkdirSync(path.join(root, "d", "a"));
  writeFileSync(path.join(root, "d", "b", "x"), "");
  writeFileSync(path.join(root, "d", "a", "z"), "");
  writeFileSync(path.join(root, "d", "a", "y"), "");
  return root;
}

test("the first regular file is the folder's own before a subfolder's, each in sorted order", () => {
  const root = tree();
  const d = path.join(root, "d");

  assert.equal(firstRegularFile(d), path.join(d, "a", "y"));
  writeFileSync(path.join(d, "top"), "");
  assert.equal(firstRegularFile(d), path.join(d, "top"));
  assert.equal(firstRegularFile(path.join(d, "top")), path.join(d, "top"));
});

test("a file the caller skips, a link and an empty folder give no first file", () => {
  const root = tree();
  const d = path.join(root, "d");
  const empty = path.join(root, "empty");
  mkdirSync(empty);
  symlinkSync(path.join(d, "a", "y"), path.join(empty, "link"));

  assert.equal(firstRegularFile(d, (file) => isInside(file, path.join(d, "a"))), path.join(d, "b", "x"));
  assert.equal(firstRegularFile(empty), undefined);
  assert.equal(holdsRegularFile(empty), false);
  assert.equal(holdsRegularFile(d), true);
});

test("a loose realpath resolves links on the way and keeps what does not exist", () => {
  const root = tree();
  symlinkSync(path.join(root, "d"), path.join(root, "link"));

  assert.equal(realpathLoose(path.join(root, "link", "a", "missing")), path.join(root, "d", "a", "missing"));
  assert.equal(realpathLoose(path.join(root, "link", "..", "d")), path.join(root, "d"));
  assert.equal(realpathLoose("/no/such/../path"), "/no/path");
});
