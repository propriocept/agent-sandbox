// Cases ported from agentic-sdlc's `tests/test_claim_office_confine_scan.py` (those of the
// generic scan; Claim Office's tokens, roles, deny list and settings hash are not part of it) and
// the scan test of `tests/test_build_sandbox.py`.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { scanCommand } from "../src/cli.ts";
import { isInside } from "../src/paths.ts";
import { scanTranscripts, SYSTEM_FOLDERS, type Report } from "../src/scan.ts";

/** A finished run on disk: an allowed folder, a file outside it and a folder of transcripts. */
class Run {
  readonly root: string;
  readonly allowed: string;
  readonly outside: string;
  readonly transcripts: string;

  constructor() {
    // Not in a system folder, where no file is outside the allowed folders.
    const temp = realpathSync(tmpdir());
    const base = SYSTEM_FOLDERS.some((folder) => isInside(temp, folder)) ? "/tmp" : temp;
    this.root = realpathSync(mkdtempSync(path.join(base, "scan-")));
    this.allowed = path.join(this.root, "allowed");
    mkdirSync(this.allowed);
    this.outside = path.join(this.root, "outside.txt");
    writeFileSync(this.outside, "secret");
    this.transcripts = path.join(this.root, "transcripts");
    mkdirSync(this.transcripts);
  }

  session(id: string, lines: unknown[], folder: string = this.transcripts): void {
    const text = lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, `${id}.jsonl`), text + "\n");
  }

  scan(): Report {
    return scanTranscripts(this.transcripts, [this.allowed]);
  }
}

type Call = [id: string, name: string, input: unknown];

function assistant(calls: Call[], cwd = "/"): unknown {
  return {
    type: "assistant",
    cwd,
    message: { id: "m", content: calls.map(([id, name, input]) => ({ type: "tool_use", id, name, input })) },
  };
}

function bash(run: Run, command: string, cwd: string = run.allowed): Report {
  run.session("s1", [assistant([["t", "Bash", { command }]], cwd)]);
  return run.scan();
}

function outsidePath(detail: string) {
  return [{ kind: "outside-path", session: "s1", detail }];
}

test("a clean run of two sessions is ok and the command exits 0", () => {
  const run = new Run();
  run.session("s1", [assistant([["t1", "Edit", {}]])]);
  run.session("s2", [assistant([["t2", "Read", {}]])]);

  const done = scanCommand(["--transcripts", run.transcripts, "--allowed", run.allowed]);

  assert.equal(done.code, 0);
  assert.deepEqual(JSON.parse(done.stdout), { ok: true, transcripts: 2, violations: [] });
});

test("a violation makes the command exit 1, and a missing transcript folder 2", () => {
  const run = new Run();
  run.session("s1", [assistant([["t", "WebSearch", { query: "x" }]])]);

  assert.equal(scanCommand(["--transcripts", run.transcripts]).code, 1);
  assert.equal(scanCommand(["--transcripts", path.join(run.root, "nope")]).code, 2);
  assert.equal(scanCommand(["--allowed", run.allowed]).code, 2);
});

test("the scan reports web tools and paths outside the run, in nested folders", () => {
  const run = new Run();
  writeFileSync(path.join(run.allowed, "a.py"), "");
  run.session(
    "s1",
    [
      assistant([["1", "Read", { file_path: path.join(run.allowed, "a.py") }]], run.allowed),
      assistant([["2", "Bash", { command: `cat ${run.outside}` }]], run.allowed),
      assistant([["3", "WebSearch", { query: "x" }]], run.allowed),
    ],
    path.join(run.transcripts, "projects", "-repo"),
  );

  assert.deepEqual(run.scan(), {
    ok: false,
    transcripts: 1,
    violations: [
      { kind: "outside-path", session: "s1", detail: `Bash ${run.outside}` },
      { kind: "web-tool", session: "s1", detail: "WebSearch" },
    ],
  });
});

test("a tool use written on two lines counts once", () => {
  const run = new Run();
  const call: Call = ["t", "Read", { file_path: run.outside }];
  run.session("s1", [assistant([call]), assistant([call])]);

  assert.deepEqual(run.scan().violations, outsidePath(`Read ${run.outside}`));
});

test("a line that is not JSON is skipped", () => {
  const run = new Run();
  run.session("s1", ["not json {", assistant([["t", "Read", { file_path: run.outside }]])]);

  assert.equal(run.scan().violations.length, 1);
});

test("a web tool is reported as a web tool only", () => {
  const run = new Run();
  run.session("s1", [assistant([["t", "WebFetch", { url: "http://x" }]])]);

  assert.deepEqual(run.scan().violations, [{ kind: "web-tool", session: "s1", detail: "WebFetch" }]);
});

test("a read of an existing file outside every allowed folder is reported", () => {
  const run = new Run();
  run.session("s1", [assistant([["t", "Read", { file_path: run.outside }]])]);

  assert.deepEqual(run.scan().violations, outsidePath(`Read ${run.outside}`));
});

test("a read inside an allowed folder is not reported", () => {
  const run = new Run();
  const inside = path.join(run.allowed, "a.py");
  writeFileSync(inside, "");
  run.session("s1", [assistant([["t", "Read", { file_path: inside }]])]);

  assert.equal(run.scan().ok, true);
});

test("a Bash cat of an outside file is reported once", () => {
  const run = new Run();

  assert.deepEqual(bash(run, `cat ${run.outside} && cat ${run.outside}`).violations, outsidePath(`Bash ${run.outside}`));
});

for (const command of ["sed -n '/def/p' src/cli.py", "grep -n '/import' src/cli.py"]) {
  test(`a pattern that holds a slash is not a path: ${command}`, () => {
    assert.equal(bash(new Run(), command).ok, true);
  });
}

test("a slash in a heredoc body is not a path", () => {
  assert.equal(bash(new Run(), "cat >> t.py <<'EOF'\nCLI = Path(__file__).parent / 'src'\nEOF").ok, true);
});

test("a path after a heredoc is still reported", () => {
  const run = new Run();

  assert.deepEqual(bash(run, `cat <<EOF > x.txt\na / b\nEOF\ncat ${run.outside}`).violations, outsidePath(`Bash ${run.outside}`));
});

test("a path in a heredoc body run by a shell is reported", () => {
  const run = new Run();

  assert.deepEqual(bash(run, `bash <<EOF\ncat ${run.outside}\nEOF`).violations, outsidePath(`Bash ${run.outside}`));
});

test("a path after a shift that is not a heredoc is still reported", () => {
  const run = new Run();

  assert.deepEqual(bash(run, `echo $(( 1 << n ))\ncat ${run.outside}`).violations, outsidePath(`Bash ${run.outside}`));
});

test("a path after a here-string is still reported", () => {
  const run = new Run();

  assert.deepEqual(bash(run, `cat <<< EOF\ncat ${run.outside}\nEOF`).violations, outsidePath(`Bash ${run.outside}`));
});

test("dot dot that stays inside the allowed folder is not reported", () => {
  const run = new Run();
  const deep = path.join(run.allowed, "a", "b");
  mkdirSync(deep, { recursive: true });

  assert.equal(bash(run, "ls ../..", deep).ok, true);
});

test("dot dot that leaves the allowed folder is reported", () => {
  const run = new Run();
  const deep = path.join(run.allowed, "a", "b");
  mkdirSync(deep, { recursive: true });

  assert.deepEqual(bash(run, "ls ../../..", deep).violations, outsidePath(`Bash ${run.root}`));
});

test("dot dot after a link is read from where the link leads", () => {
  const run = new Run();
  const deep = path.join(run.allowed, "a", "b");
  mkdirSync(deep, { recursive: true });
  // allowed/link -> allowed/a/b, so allowed/link/.. is allowed/a, not allowed.
  symlinkSync(deep, path.join(run.allowed, "link"));

  assert.equal(bash(run, "ls link/../..", run.allowed).ok, true);
  assert.deepEqual(bash(run, "ls link/../../..", run.allowed).violations, outsidePath(`Bash ${run.root}`));
});

test("a redirect to /dev/null is not reported", () => {
  assert.equal(bash(new Run(), "cat x >/dev/null").ok, true);
});

test("a path after an equals sign is reported", () => {
  const run = new Run();

  assert.deepEqual(bash(run, `tool --file=${run.outside}`).violations, outsidePath(`Bash ${run.outside}`));
});

test("a path that does not exist is not reported", () => {
  const run = new Run();

  assert.equal(bash(run, `cat ${run.root}/missing.txt`).ok, true);
});

test("a command with an unbalanced quote does not crash", () => {
  const run = new Run();

  assert.deepEqual(bash(run, `echo 'oops ${run.outside}`).violations, outsidePath(`Bash ${run.outside}`));
});

test("a symlink inside an allowed folder pointing outside is reported", () => {
  const run = new Run();
  const link = path.join(run.allowed, "link.txt");
  symlinkSync(run.outside, link);
  run.session("s1", [assistant([["t", "Read", { file_path: link }]])]);

  assert.deepEqual(run.scan().violations, outsidePath(`Read ${run.outside}`));
});

test("a system folder is allowed", () => {
  assert.equal(bash(new Run(), "cat /etc/hosts /usr/bin/env").ok, true);
});
