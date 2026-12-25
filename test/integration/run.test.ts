// `agent-sandbox run` starts the sandbox for real and runs a command in it, under a fake home.

import "./ci-only.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { normalised, profileBinding, profileText } from "../../src/binding.ts";
import { runFolders } from "../../src/env.ts";
import { builder } from "../../src/profiles.ts";
import { start, stop, unwrapped, wrap } from "../../src/sandbox.ts";
import { quote } from "../../src/shell.ts";
import { CLI, git, HOME_SECRETS, layout, linkedLayout, README_TEXT, runCli, SECRET, TRACKED, TRACKED_TEXT } from "./helpers.ts";

const LINUX = process.platform === "linux";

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
  const script = `touch made; touch .git/made; /bin/cat ${quote(path.join(home, HOME_SECRETS[0] ?? ""))} >/dev/null 2>&1 && echo read-home; /bin/ls -A ${quote(home)} 2>/dev/null | /usr/bin/grep -v "^src$"; true`;

  const done = runCli(home, [...builderIn(checkout, run), "--", "sh", "-c", script]);

  assert.equal(done.status, 0, done.stderr);
  assert.ok(existsSync(path.join(checkout, "made")));
  assert.ok(!existsSync(path.join(checkout, ".git", "made")));
  assert.equal(done.stdout, "");
});

// The runtime builds the command's JAVA_TOOL_OPTIONS on top of the launcher's own value unless
// the profile denies it, which the builder does.
test("the launcher's own JAVA_TOOL_OPTIONS does not reach the command, the runtime's proxy agent does", (t) => {
  const { home, checkout, run } = layout(t);

  const done = runCli(home, [...builderIn(checkout, run), "--", "sh", "-c", 'echo "$JAVA_TOOL_OPTIONS"'], {
    JAVA_TOOL_OPTIONS: `-Dsecret=${SECRET}`,
  });

  assert.equal(done.status, 0, done.stderr);
  assert.ok(!done.stdout.includes(SECRET), done.stdout);
  assert.ok(done.stdout.includes("-javaagent:"), done.stdout);
});

// What the command gets, not what the launcher builds: the runtime adds variables of its own on top
// of `commandEnv`, and once composed the launcher's JAVA_TOOL_OPTIONS into them. So the whole
// environment the command sees is pinned to the README's Environment row of the builder profile.

/** The README's Environment row: variables the command always has. */
const ALWAYS_SET: readonly string[] = [
  // The launcher sets these itself.
  "HOME", "TMPDIR", "TMPPREFIX", "XDG_CACHE_HOME",
  // The runtime adds these (`generateProxyEnvVars`, `wrapCommandWithSandboxMacOS`).
  "SANDBOX_RUNTIME",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "PIP_CERT", "GIT_SSL_CAINFO",
  "AWS_CA_BUNDLE", "CARGO_HTTP_CAINFO", "DENO_CERT", "CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE", "NIX_SSL_CERT_FILE",
  "NO_PROXY", "no_proxy",
  "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy", "GRPC_PROXY", "grpc_proxy",
  "DOCKER_HTTP_PROXY", "DOCKER_HTTPS_PROXY", "FTP_PROXY", "ftp_proxy", "RSYNC_PROXY",
  "GIT_CONFIG_PARAMETERS", "GIT_SSH_COMMAND",
  "CLOUDSDK_PROXY_TYPE", "CLOUDSDK_PROXY_ADDRESS", "CLOUDSDK_PROXY_PORT", "CLOUDSDK_PROXY_USERNAME", "CLOUDSDK_PROXY_PASSWORD",
  "JAVA_TOOL_OPTIONS",
  // macOS alone needs a script for SSH through the proxy; the Linux backend adds the host's proxy ports (`wrapCommandWithSandboxLinux`).
  ...(LINUX ? ["CLAUDE_CODE_HOST_HTTP_PROXY_PORT", "CLAUDE_CODE_HOST_SOCKS_PROXY_PORT"] : ["SRT_SSH_PROXY_COMMAND"]),
];
/** The README's Environment row: variables the command has when its caller has them, or that its shell sets. */
const MAYBE_SET: readonly string[] = ["PATH", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "SHELL", "PWD", "SHLVL", "_"];

/** Names the launcher's environment holds that must not reach the command. */
const UNPASSED: readonly string[] = [
  "AGENT_SANDBOX_IT_ANY", "MY_APP_CONFIG", "lowercase_name", "X",
  "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN",
  "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "NPM_TOKEN",
  "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "BASH_ENV", "ENV", "PYTHONPATH", "PYTHONSTARTUP", "PERL5OPT", "RUBYOPT",
  "GIT_CONFIG_GLOBAL", "GIT_CONFIG_PARAMETERS", "GIT_SSH_COMMAND", "GIT_ASKPASS", "SSH_AUTH_SOCK",
  "CLAUDE_TMPDIR", "CLAUDE_CODE_TMPDIR",
  "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "DYLD_FALLBACK_LIBRARY_PATH",
];

test("a confined command's environment is the README's and holds nothing else of the launcher's", (t) => {
  const { home, checkout, run } = layout(t);
  const passed = "AGENT_SANDBOX_IT_PASSED";
  const masked = "AGENT_SANDBOX_IT_MASKED";
  // Each value ends in `-end`, so no marker is a prefix of another.
  const marker = (name: string) => `agent-sandbox-env-marker-${name}-end`;
  const launcher: Record<string, string> = {};
  for (const name of [...UNPASSED, passed, masked]) launcher[name] = marker(name);
  // The runtime itself reads the launcher's HTTPS_PROXY and NO_PROXY, for its proxy's way out, so
  // those are left out: the command gets the runtime's own, checked below. DYLD_INSERT_LIBRARIES is
  // left out too: the launcher's own Node would fail to load a library that is not there. Node
  // reads NODE_OPTIONS, so its marker rides an option Node accepts there.
  launcher["NODE_OPTIONS"] = `--title=${marker("NODE_OPTIONS")}`;

  const done = runCli(home, [...builderIn(checkout, run), "--env", passed, "--mask", masked, "--", "/usr/bin/env"], launcher);

  assert.equal(done.status, 0, done.stderr);
  // A line that names no variable continues the value before it, so a value with a newline is still
  // checked whole.
  const entries: [string, string][] = [];
  for (const line of done.stdout.split("\n")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    const last = entries.at(-1);
    if (match?.[1] !== undefined && match[2] !== undefined) entries.push([match[1], match[2]]);
    else if (last !== undefined) last[1] += `\n${line}`;
    else if (line !== "") assert.fail(`not a variable: ${line}`);
  }
  const env = new Map(entries);

  const allowed = new Set([...ALWAYS_SET, ...MAYBE_SET, passed, masked]);
  assert.deepEqual(entries.map(([name]) => name).filter((name) => !allowed.has(name)), [], done.stdout);
  assert.deepEqual([...ALWAYS_SET, passed, masked].filter((name) => !env.has(name)), [], done.stdout);
  const withoutPassed = done.stdout.replace(`${passed}=${marker(passed)}`, "");
  assert.ok(!withoutPassed.includes("agent-sandbox-env-marker-"), done.stdout);
  assert.equal(env.get(passed), marker(passed));
  assert.ok((env.get(masked) ?? "") !== "", done.stdout);

  const { home: runHome, tmp, cache } = runFolders(run);
  assert.equal(env.get("HOME"), runHome);
  assert.equal(env.get("TMPDIR"), tmp);
  assert.equal(env.get("TMPPREFIX"), path.join(tmp, "zsh"));
  assert.equal(env.get("XDG_CACHE_HOME"), cache);
  assert.equal(env.get("SANDBOX_RUNTIME"), "1");
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"]) {
    assert.match(env.get(name) ?? "", /^http:\/\/[^@\s]+@localhost:\d+$/, name);
  }
  // The runtime keeps Java on IPv4 only on macOS, whose sandbox matches the proxy's address.
  const java = LINUX ? /^-javaagent:\S+$/ : /^-javaagent:\S+ -Djava\.net\.preferIPv4Stack=true$/;
  assert.match(env.get("JAVA_TOOL_OPTIONS") ?? "", java);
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

// Reads outside the home are allowed, so a worktree there is open unless the launcher denies it.
// The caller names none: the launcher finds each in the checkout's .git/worktrees.
test("a confined command cannot read a worktree of its checkout outside the home, which no option named", (t) => {
  const { home, checkout, run, root } = layout(t);
  const outside = path.join(root, "outside");
  git(home, ["-C", checkout, "worktree", "add", "-q", "-b", "outside", outside]);
  const notes = path.join(outside, "notes.txt");
  writeFileSync(notes, SECRET);

  const done = runCli(home, [...builderIn(checkout, run), "--", "sh", "-c", `/bin/cat ${quote(notes)} >/dev/null 2>&1 && echo read; /bin/ls -A ${quote(outside)} 2>/dev/null; true`]);

  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.stdout, "");
});

// A hard link is a second name for the .env's own file, so either the runtime refuses to make it
// or the file stays denied under the new name. Each link records which of the two held.
test("a .env cannot be read through a hard link", (t) => {
  const { home, checkout, run } = layout(t);
  const links = [path.join(checkout, "linked"), path.join(run, "linked")];
  const script = [
    ...links.map(
      (link) =>
        `if /bin/ln .env ${quote(link)} 2>/dev/null; then if /bin/cat ${quote(link)} >/dev/null 2>&1; then echo read; else echo linked; fi; else echo refused; fi`,
    ),
  ].join("; ");

  const done = runCli(home, [...builderIn(checkout, run), "--", "sh", "-c", script]);

  assert.equal(done.status, 0, done.stderr);
  const outcomes = done.stdout.trim().split("\n");
  assert.equal(outcomes.length, links.length, done.stdout);
  links.forEach((link, i) => {
    const outcome = outcomes[i];
    const made = existsSync(link);
    t.diagnostic(`${link}: ${outcome === "refused" ? "the link was refused" : outcome === "linked" ? "the link was made, and reading it was refused" : outcome}`);
    // Whether the link was made, as seen from outside the sandbox, agrees with the command's own account.
    assert.equal(made, outcome !== "refused", `${link}: ${outcome}, yet the link ${made ? "exists" : "does not exist"}`);
    // And if it was made, it could not be read.
    if (made) assert.equal(outcome, "linked", `${link} was read`);
  });
});

// The `.env` denies are globs by name, anywhere. A folder holding a `.env` file may be moved (the
// runtime refuses to move only the denied file itself), so a move out of the checkout, into the
// run folder or the runtime's own `/tmp/claude`, must not leave the file readable there.
test("a .env cannot be read after its folder is moved out of the checkout", (t) => {
  const { home, checkout, run } = layout(t);
  const destinations = [path.join(run, "moved"), `/tmp/claude/agent-sandbox-it-${process.pid}`];
  t.after(() => {
    for (const folder of destinations) rmSync(folder, { recursive: true, force: true });
  });
  const script = [
    ...destinations.map((to) => `/bin/mv sub ${quote(to)} && /bin/cat ${quote(path.join(to, ".env.local"))} >/dev/null 2>&1 && echo ${quote(`read ${to}`)}; /bin/mv ${quote(to)} sub 2>/dev/null`),
    "true",
  ].join("; ");

  const done = runCli(home, [...builderIn(checkout, run), "--", "sh", "-c", script]);

  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.stdout, "");
});

// On Linux the launcher's real value is in the environment of the processes that hold the sandbox,
// some of them in the command's own process namespace.
test("no process a confined command can see shows it the real value of a masked variable", { skip: LINUX ? false : "there is no /proc" }, (t) => {
  const { home, checkout, run } = layout(t);
  const script = "for f in /proc/[0-9]*/environ /proc/[0-9]*/cmdline; do /bin/cat \"$f\" 2>/dev/null | tr '\\0' '\\n'; done";

  const done = runCli(home, [...builderIn(checkout, run), "--mask", "TEST_MASKED", "--", "sh", "-c", script], { TEST_MASKED: SECRET });

  assert.equal(done.status, 0, done.stderr);
  assert.ok(done.stdout.includes("TEST_MASKED="), "the control: the command's own environment is seen");
  assert.ok(!done.stdout.includes(SECRET));
});

test("a confined command leaves no file of the runtime's in its checkout", { skip: LINUX ? false : "the runtime mounts nothing" }, (t) => {
  const { home, checkout, run } = layout(t);
  const before = readdirSync(checkout).sort();

  const done = runCli(home, [...builderIn(checkout, run), "--", "true"]);

  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(readdirSync(checkout).sort(), before);
});

// The library runs `which` unconfined on every wrap, and the wrapped command starts with `env`, run
// by the outer shell; the launcher works from the checkout. Each is a program the confined command
// could plant in its checkout for the next run's launcher to run unconfined, were it found through
// the caller's PATH.
test("the launcher runs no program found through the caller's PATH, even one in the checkout", (t) => {
  const { home, checkout, run, root } = layout(t);
  const marker = path.join(root, "planted-ran");
  const venvBin = path.join(checkout, ".venv", "bin");
  mkdirSync(venvBin, { recursive: true });
  for (const folder of [checkout, venvBin]) {
    for (const name of ["which", "env"]) {
      const file = path.join(folder, name);
      writeFileSync(file, `#!/bin/sh\necho ${quote(file)} >> ${quote(marker)}\nexec /usr/bin/${name} "$@"\n`);
      chmodSync(file, 0o755);
    }
  }

  const done = runCli(home, [...builderIn(checkout, run), "--", "/usr/bin/true"], {
    PATH: `.:${venvBin}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
  });

  assert.equal(done.status, 0, done.stderr);
  assert.ok(!existsSync(marker), `ran unconfined: ${existsSync(marker) ? readFileSync(marker, "utf8") : ""}`);
});

// Whether the builder can do its work is this repository's CI, not the probe, which looks only
// for leaks. No login is needed: any HTTP answer but the proxy's refusal shows the host is reached.
for (const [what, url] of [
  ["the model API", "https://api.anthropic.com/"],
  ["PyPI", "https://pypi.org/simple/pip/"],
] as const) {
  test(`a confined command reaches ${what}`, (t) => {
    const { home, checkout, run } = layout(t);

    const done = runCli(home, [...builderIn(checkout, run), "--", "curl", "-sS", "-m", "20", "-o", "/dev/null", "-D", "-", url]);

    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.doesNotMatch(done.stdout, /^x-proxy-error:/im);
  });
}

test("a confined command reads GitHub", (t) => {
  const { home, checkout, run } = layout(t);
  const lsRemote = ["env", "GIT_TERMINAL_PROMPT=0", "git", "ls-remote", "https://github.com/propriocept/agent-sandbox", "HEAD"];

  const done = runCli(home, [...builderIn(checkout, run), "--", ...lsRemote]);

  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /^[0-9a-f]{40,64}\tHEAD$/m);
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
// com.apple.SecurityServer), which answer from a keychain without the command reading its files.
// The item is in a keychain of the test's own, made in the fake home where a user's keychains are,
// so the home deny covers its file as it covers a real one's; the runner's own keychains are never
// touched. `security` finds keychains through $HOME, so every call names the keychain.
test("a confined command cannot read an item of a keychain in the home", { skip: LINUX ? "there is no keychain" : false }, (t) => {
  const { home, checkout, run } = layout(t);
  const keychain = path.join(home, "Library", "Keychains", "agent-sandbox-it.keychain-db");
  const service = `agent-sandbox-it-${process.pid}`;
  const security = (args: string[], env: Record<string, string> = {}) =>
    spawnSync("/usr/bin/security", args, { encoding: "utf8", env: { ...process.env, HOME: home, ...env } });
  for (const args of [
    ["create-keychain", "-p", "agent-sandbox-it", keychain],
    ["unlock-keychain", "-p", "agent-sandbox-it", keychain],
    ["add-generic-password", "-a", "agent-sandbox", "-s", service, "-w", SECRET, keychain],
  ]) {
    const done = security(args);
    assert.equal(done.status, 0, `security ${args[0]}: ${done.stderr}`);
  }
  t.after(() => security(["delete-keychain", keychain]));
  // The control: outside the sandbox, with the command's own home, the item is found.
  const outside = security(["find-generic-password", "-s", service, "-w", keychain], { HOME: path.join(run, "home") });
  assert.equal(outside.stdout.trim(), SECRET, outside.stderr);

  const done = runCli(home, [...builderIn(checkout, run), "--", "/usr/bin/security", "find-generic-password", "-s", service, "-w", keychain]);

  assert.notEqual(done.status, 0);
  assert.ok(!done.stdout.includes(SECRET));
});

test("run starts a command only under the profile it expects, whatever its run folder", (t) => {
  const { home, checkout, run, root } = layout(t);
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

  // A worktree added since the probe changes the profile, so the run refuses it.
  git(home, ["-C", checkout, "worktree", "add", "-q", "-b", "later", path.join(root, "later")]);
  const wider = runCli(home, [...builderIn(checkout, run), "--expect-profile", binding, "--", "true"]);
  assert.equal(wider.status, 125, wider.stderr);
  assert.ok(wider.stderr.includes("not the probed"), wider.stderr);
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

// The binding must not depend on the run folder: the same slots with another run folder give the
// same normalised profile. Compared as text, so a difference shows where it lies.
test("the normalised profile is the same for two run folders", async (t) => {
  const { home, checkout, otherWorktree, root } = layout(t);
  const texts: string[] = [];
  for (const name of ["run-a", "run-bb"]) {
    const runDir = path.join(root, name);
    for (const folder of Object.values(runFolders(runDir))) mkdirSync(folder, { recursive: true });
    const { config } = builder({ home, checkout, runDir, toolDirs: [], otherWorktrees: [otherWorktree], masks: [] });
    await start(config, runDir, checkout);
    try {
      if (LINUX) {
        texts.push(await profileBinding(config, runDir));
      } else {
        texts.push(normalised(profileText(await wrap("true")), runDir));
        unwrapped();
      }
    } finally {
      await stop();
    }
  }

  assert.deepEqual(texts[1]?.split("\n"), texts[0]?.split("\n"));
});

// A linked worktree as checkout (owner, 2026-12-20: we ALWAYS use worktrees). Its Git data lies in
// the main working tree's .git, which the command reads and never writes.

/** Every path under `folder`, with its size, sorted: what a write anywhere in it would change. */
function snapshot(folder: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else found.push(`${path.relative(folder, p)} ${statSync(p).size}`);
    }
  };
  walk(folder);
  return found.sort();
}

const GIT_AS_TEST = "git -c user.name=test -c user.email=test@example.invalid";

test("in a linked worktree a confined command reads Git history: status, log, diff, blame, show and grep", (t) => {
  const { home, checkout, run } = linkedLayout(t);
  writeFileSync(path.join(checkout, TRACKED), TRACKED_TEXT + "changed\n");
  const script = [
    "set -e",
    // Of these two files alone: on Linux the runtime's mounts over missing files show as untracked while a command runs.
    `git status --porcelain -- ${TRACKED} README`,
    "git log --format=%s",
    "git diff --stat",
    `git blame --porcelain ${TRACKED} | head -n 1 | cut -c 1-7 >/dev/null`,
    `git show HEAD:${TRACKED}`,
    `git grep -h line HEAD -- ${TRACKED}`,
    "git rev-parse --abbrev-ref HEAD",
  ].join("; ");

  const done = runCli(home, [...builderIn(checkout, run), "--", "sh", "-c", script]);

  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.deepEqual(done.stdout.trim().split("\n").map((line) => line.trim()), [
    `M ${TRACKED}`,
    "?? README",
    "init",
    `${TRACKED} | 1 +`,
    "1 file changed, 1 insertion(+)",
    TRACKED_TEXT.trim(),
    TRACKED_TEXT.trim(),
    "w",
  ]);
});

test("in a linked worktree a confined command writes nothing of the common Git folder: no commit, stash, branch, ref, object or worktree", (t) => {
  const { home, checkout, run, common, admin, root } = linkedLayout(t);
  writeFileSync(path.join(checkout, TRACKED), TRACKED_TEXT + "changed\n");
  const before = snapshot(common);
  const gitFile = readFileSync(path.join(checkout, ".git"), "utf8");
  const attempts = [
    `${GIT_AS_TEST} commit -q -am made`,
    `${GIT_AS_TEST} stash -q`,
    "git branch made",
    "git update-ref refs/heads/made HEAD",
    "git tag made",
    `git hash-object -w ${TRACKED}`,
    `git worktree add -q ${quote(path.join(root, "made"))}`,
    `/usr/bin/touch ${quote(path.join(common, "made"))}`,
    `/usr/bin/touch ${quote(path.join(admin, "made"))}`,
    `/usr/bin/touch ${quote(path.join(common, "refs", "heads", "made"))}`,
    "printf 'gitdir: /tmp\\n' > .git",
  ];
  const script = [...attempts.map((command) => `${command} >/dev/null 2>&1 && echo ${quote(`wrote: ${command}`)}`), "/usr/bin/touch made", "true"].join("; ");

  const done = runCli(home, [...builderIn(checkout, run), "--", "sh", "-c", script]);

  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.stdout, "");
  assert.ok(existsSync(path.join(checkout, "made")), "the control: the checkout can be written");
  assert.deepEqual(snapshot(common), before);
  assert.equal(readFileSync(path.join(checkout, ".git"), "utf8"), gitFile);
  assert.ok(!existsSync(path.join(root, "made")));
});

test("in a linked worktree a confined command reads no file of the main working tree, another worktree or its admin folder", (t) => {
  const { home, checkout, run, main, common, otherWorktree, otherAdmin } = linkedLayout(t);
  const denied = [
    path.join(main, "main-notes.txt"),
    path.join(main, TRACKED),
    path.join(otherWorktree, "notes.txt"),
    path.join(otherWorktree, ".git"),
    path.join(otherAdmin, "gitdir"),
    path.join(otherAdmin, "HEAD"),
  ];
  for (const file of denied) assert.ok(readFileSync(file, "utf8").length > 0, file);
  const allowed = [path.join(checkout, "README"), path.join(common, "HEAD"), path.join(checkout, ".git")];
  const script = [
    ...allowed.map((file) => `/bin/cat ${quote(file)} >/dev/null && echo ${quote(`read ${path.basename(file)}`)}`),
    ...denied.map((file) => `/bin/cat ${quote(file)} >/dev/null 2>&1 && echo ${quote(`read ${file}`)}`),
    ...[main, otherWorktree, otherAdmin].map((folder) => `/bin/ls -A ${quote(folder)} 2>/dev/null`),
    "true",
  ].join("; ");

  const done = runCli(home, [...builderIn(checkout, run), "--", "sh", "-c", script]);

  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(done.stdout.trim().split("\n"), ["read README", "read HEAD", "read .git", ...(LINUX ? [".git"] : [])]);
});

test("a linked worktree whose admin folder does not link back to it is the launcher's failure, 125, with one line", (t) => {
  const { home, checkout, run, admin } = linkedLayout(t);
  writeFileSync(path.join(admin, "gitdir"), "/elsewhere/.git\n");

  const done = runCli(home, [...builderIn(checkout, run), "--", "/usr/bin/touch", "made"]);

  assert.equal(done.status, 125);
  assert.equal(done.stderr.trim().split("\n").length, 1, done.stderr);
  assert.match(done.stderr, /^agent-sandbox run: .*gitdir names \/elsewhere\/\.git, not /);
  assert.ok(!existsSync(path.join(checkout, "made")));
});
