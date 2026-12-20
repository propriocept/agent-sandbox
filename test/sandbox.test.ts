import assert from "node:assert/strict";
import { test } from "node:test";
import { commandEnv } from "../src/env.ts";
import { absoluteEnv, confinePath, LAUNCHER_PATH, restorePath } from "../src/sandbox.ts";

test("the launcher's PATH is the system's folders only, while the command keeps the caller's", () => {
  const launcher: Record<string, string | undefined> = { PATH: ".:/work/app/.venv/bin:/usr/bin" };
  const command = commandEnv(launcher, "/tmp/run");

  const before = confinePath(launcher);

  assert.equal(LAUNCHER_PATH, "/usr/bin:/bin");
  assert.equal(launcher["PATH"], "/usr/bin:/bin");
  assert.equal(command["PATH"], ".:/work/app/.venv/bin:/usr/bin");
  restorePath(launcher, before);
  assert.equal(launcher["PATH"], ".:/work/app/.venv/bin:/usr/bin");
});

test("a launcher with no PATH gets the system's folders, and none again afterwards", () => {
  const launcher: Record<string, string | undefined> = {};

  const before = confinePath(launcher);

  assert.equal(launcher["PATH"], "/usr/bin:/bin");
  restorePath(launcher, before);
  assert.equal("PATH" in launcher, false);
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
