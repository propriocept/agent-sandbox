import assert from "node:assert/strict";
import { test } from "node:test";
import { commandEnv } from "../src/env.ts";
import { absoluteEnv, LAUNCHER_PATH, launcherEnv, restoreEnv, setEnv } from "../src/sandbox.ts";

test("the launcher's PATH is the system's folders only, while the command keeps the caller's", () => {
  const launcher: Record<string, string | undefined> = { PATH: ".:/work/app/.venv/bin:/usr/bin" };
  const command = commandEnv(launcher, "/tmp/run");

  const before = setEnv(launcher, launcherEnv("/tmp/run"));

  assert.equal(LAUNCHER_PATH, "/usr/bin:/bin");
  assert.equal(launcher["PATH"], "/usr/bin:/bin");
  assert.equal(command["PATH"], ".:/work/app/.venv/bin:/usr/bin");
  restoreEnv(launcher, before);
  assert.equal(launcher["PATH"], ".:/work/app/.venv/bin:/usr/bin");
});

test("the command's temp folder is the run folder's, and the launcher's own TMPDIR is left as it is", () => {
  const launcher: Record<string, string | undefined> = { TMPDIR: "/var/folders/xy/T/", PATH: "/usr/bin" };
  const command = commandEnv(launcher, "/tmp/run");

  const before = setEnv(launcher, launcherEnv("/tmp/run"));

  assert.equal(launcher["TMPDIR"], "/var/folders/xy/T/");
  assert.equal(launcher["CLAUDE_CODE_TMPDIR"], "/tmp/run/tmp");
  assert.equal(command["TMPDIR"], "/tmp/run/tmp");
  restoreEnv(launcher, before);
  assert.deepEqual(launcher, { TMPDIR: "/var/folders/xy/T/", PATH: "/usr/bin" });
});

test("a launcher with none of the variables gets them while the sandbox is up, and none again afterwards", () => {
  const launcher: Record<string, string | undefined> = {};

  const before = setEnv(launcher, launcherEnv("/tmp/run"));

  assert.equal(launcher["PATH"], "/usr/bin:/bin");
  restoreEnv(launcher, before);
  assert.deepEqual(launcher, {});
});

test("the wrapped command's leading env is named by path", () => {
  const wrapped = "env SANDBOX_RUNTIME=1 /usr/bin/sandbox-exec -p '(version 1)' /bin/bash -c 'env | sort'";

  assert.equal(absoluteEnv(wrapped), "/usr/bin/env SANDBOX_RUNTIME=1 /usr/bin/sandbox-exec -p '(version 1)' /bin/bash -c 'env | sort'");
});

test("a wrapped command that does not start with env is refused rather than run", () => {
  for (const wrapped of ["true", "environment x", "/usr/bin/sandbox-exec -p x true"]) {
    assert.throws(() => absoluteEnv(wrapped), { message: "the sandbox runtime's wrapped command does not start with env" });
  }
});
