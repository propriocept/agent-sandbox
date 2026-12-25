import assert from "node:assert/strict";
import { test } from "node:test";
import { isolation } from "../src/linux.ts";
import { checkedBwrap } from "../src/sandbox.ts";
import { quoteAll } from "../src/shell.ts";

const OPTIONS = ["--new-session", "--die-with-parent", "--unshare-net"];
const MOUNTS = ["--ro-bind", "/", "/", "--bind", "/w/app", "/w/app"];
const REST = ["--dev", "/dev", "--unshare-pid", "--unshare-user", "--cap-drop", "ALL", "--proc", "/proc"];
const SCRIPT = "SRT_ALLOW_NESTED_USERNS=0 /srt/vendor/seccomp/x64/apply-seccomp /bin/bash -c true";

/** A command as the library writes one on Linux, without the words `left` names. */
function wrapped(options: { bwrap?: string; left?: readonly string[]; mounts?: readonly string[]; script?: string } = {}): string {
  const { bwrap = "/usr/bin/bwrap", left = [], mounts = MOUNTS, script = SCRIPT } = options;
  const words = [...OPTIONS, ...mounts, ...REST].filter((word) => !left.includes(word));
  return quoteAll([bwrap, ...words, "--", "/bin/bash", "-c", script]);
}

test("the isolation is the same whatever the mounts, and names each part", () => {
  const first = isolation(wrapped());

  assert.equal(isolation(wrapped({ mounts: ["--ro-bind", "/", "/", "--ro-bind", "/dev/null", "/w/app/.env"] })), first);
  assert.deepEqual(first.split("\n"), [
    "--new-session",
    "--die-with-parent",
    "--unshare-net",
    "--unshare-pid",
    "--unshare-user",
    "--cap-drop ALL",
    "--proc /proc",
    "--dev /dev",
    "apply-seccomp",
  ]);
});

test("an added capability changes the isolation", () => {
  assert.ok(isolation(wrapped({ mounts: ["--cap-add", "CAP_SETFCAP"] })).includes("\n--cap-add CAP_SETFCAP\n"));
});

for (const option of ["--new-session", "--die-with-parent", "--unshare-net", "--unshare-pid", "--unshare-user", "--cap-drop", "--proc", "--dev"]) {
  test(`a command without ${option} is refused rather than run`, () => {
    assert.throws(() => checkedBwrap(wrapped({ left: [option] })), (error) => error instanceof Error && error.message.startsWith(`the sandbox runtime's wrapped command has no ${option}`));
  });
}

test("a command without the seccomp helper is refused rather than run", () => {
  assert.throws(() => checkedBwrap(wrapped({ script: "/bin/bash -c true" })), { message: "the sandbox runtime's wrapped command does not run its seccomp helper" });
});

test("only bubblewrap by path is run, directly or through the line the library writes for a long profile", () => {
  const direct = wrapped();
  const long = quoteAll(["/bin/sh", "-c", 'exec 9<"$1" && shift && exec "$@"', "srt-args", "/proc/1/fd/9", "/usr/bin/bwrap", ...OPTIONS, "--args", "9", ...REST, "--", "/bin/bash", "-c", SCRIPT]);

  assert.equal(checkedBwrap(direct), direct);
  assert.equal(checkedBwrap(long), long);
  for (const other of [wrapped({ bwrap: "bwrap" }), "true"]) {
    assert.throws(() => checkedBwrap(other), { message: "the sandbox runtime's wrapped command does not run /usr/bin/bwrap" });
  }
});
