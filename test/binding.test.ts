import assert from "node:assert/strict";
import { test } from "node:test";
import { BINDING, bindingOf, normalised, profileText } from "../src/binding.ts";
import { builder, type Slots } from "../src/profiles.ts";
import { quoteAll } from "../src/shell.ts";

/** A profile as the library writes one, for a run folder `run`, a log tag and a proxy port. */
function profile(run: string, tag = "CMD64_dHJ1ZQ==_END__k3j9x0a1b_SBX", port = 51234, ca = "srt-ca-1lSLMR"): string {
  return [
    "(version 1)",
    `(deny default (with message "${tag}"))`,
    `; LogTag: ${tag}`,
    `(allow network-outbound (remote ip "localhost:${port}"))`,
    `(allow file-write* (subpath "${run}") (with message "${tag}"))`,
    `(deny file-write* (regex #"^${run.replaceAll(".", "\\\\.")}/x\\\\.lock$"))`,
    '(allow file-write* (subpath "/tmp/claude"))',
    `(allow file-read* (subpath "/private/var/folders/td/T/${ca}/ca.crt"))`,
  ].join("\n");
}

const SLOTS: Slots = { home: "/home/u", checkout: "/home/u/src/app", runDir: "/tmp/run.1", toolDirs: [], otherWorktrees: [], masks: [] };

test("the profile is the word after sandbox-exec -p in the wrapped command", () => {
  const text = profile("/tmp/run.1");
  const wrapped = quoteAll(["env", "HTTP_PROXY=http://localhost:1", "/usr/bin/sandbox-exec", "-p", text, "/bin/zsh", "-c", "true"]);

  assert.equal(profileText(wrapped), text);
  assert.throws(() => profileText("env /bin/zsh -c true"), { message: "no /usr/bin/sandbox-exec -p <profile> in the wrapped command" });
  assert.throws(() => profileText("/usr/bin/sandbox-exec -p"), { message: "no /usr/bin/sandbox-exec -p <profile> in the wrapped command" });
});

test("normalising replaces the log tag, the proxy ports, the CA folder's random part and every spelling of the run folder", () => {
  const text = normalised(profile("/tmp/run.1"), "/tmp/run.1");

  assert.ok(!text.includes("CMD64_"));
  assert.ok(!text.includes("51234"));
  assert.ok(!text.includes("run.1") && !text.includes("run\\\\.1"), text);
  assert.ok(text.includes('(subpath "<run-dir>")'));
  assert.ok(text.includes('(subpath "/tmp/claude")'));
  assert.ok(text.includes('(subpath "/private/var/folders/td/T/srt-ca-<random>/ca.crt")'), text);
});

test("two starts of the same profile in different run folders bind alike", () => {
  const other = { ...SLOTS, runDir: "/tmp/run.2" };

  const first = bindingOf(profile("/tmp/run.1"), builder(SLOTS).config, "/tmp/run.1");
  const second = bindingOf(profile("/tmp/run.2", "CMD64_dHJ1ZQ==_END__zz99yy88x_SBX", 60001, "srt-ca-kKcTOV"), builder(other).config, "/tmp/run.2");

  assert.match(first, BINDING);
  assert.equal(second, first);
});

test("a profile or a configuration that differs beyond the run folder binds differently", () => {
  const base = bindingOf(profile("/tmp/run.1"), builder(SLOTS).config, "/tmp/run.1");
  const widened = builder(SLOTS).config;
  widened.network.allowedDomains = [...widened.network.allowedDomains, "example.com"];

  assert.notEqual(bindingOf(profile("/tmp/run.1") + "\n(allow network*)", builder(SLOTS).config, "/tmp/run.1"), base);
  assert.notEqual(bindingOf(profile("/tmp/run.1"), widened, "/tmp/run.1"), base);
  assert.notEqual(bindingOf(profile("/tmp/run.1"), builder({ ...SLOTS, otherWorktrees: ["/home/u/src/x"] }).config, "/tmp/run.1"), base);
  const unfiltered = builder(SLOTS).config;
  delete unfiltered.network.filterRequest;
  assert.notEqual(bindingOf(profile("/tmp/run.1"), unfiltered, "/tmp/run.1"), base);
});
