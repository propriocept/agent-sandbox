import assert from "node:assert/strict";
import { test } from "node:test";
import type { RequestInfo } from "@anthropic-ai/sandbox-runtime";
import { githubReadOnly } from "../src/filter.ts";

type Row = [method: string, url: string, action: "allow" | "deny"];

const TABLE: Row[] = [
  ["GET", "https://github.com/o/r/info/refs?service=git-upload-pack", "allow"],
  ["POST", "https://github.com/o/r/git-upload-pack", "allow"],
  ["GET", "https://github.com/o/r/info/refs?service=git-receive-pack", "deny"],
  ["HEAD", "https://github.com/o/r/info/refs?service=git-receive-pack", "deny"],
  ["POST", "https://github.com/o/r/git-receive-pack", "deny"],
  ["GET", "https://api.github.com/repos/o/r", "allow"],
  ["HEAD", "https://api.github.com/repos/o/r", "allow"],
  ["POST", "https://api.github.com/repos/o/r/issues", "deny"],
  ["PATCH", "https://api.github.com/repos/o/r", "deny"],
  ["PUT", "https://api.github.com/repos/o/r/contents/x", "deny"],
  ["DELETE", "https://api.github.com/repos/o/r", "deny"],
  ["OPTIONS", "https://api.github.com/", "deny"],
  ["POST", "https://api.github.com/graphql", "deny"],
  ["POST", "https://api.github.com/git-upload-pack/x", "deny"],
  // GitHub routes a POST to PATCH routes: this one answers as "update a reference".
  ["POST", "https://api.github.com/repos/o/r/git/refs/heads/git-upload-pack", "deny"],
  ["POST", "https://api.github.com/o/r/git-upload-pack", "deny"],
  ["POST", "https://codeload.github.com/o/r/git-upload-pack", "deny"],
  ["POST", "https://github.com/a/b/c/git-upload-pack", "deny"],
  ["POST", "https://github.com/a/git-upload-pack", "deny"],
  ["POST", "https://github.com//b/git-upload-pack", "deny"],
  ["POST", "https://github.com/a/b%2Fc/git-upload-pack", "deny"],
  ["POST", "https://github.com/a/b/git-upload-pack/", "deny"],
  ["POST", "https://github.com/a/b.git/git-upload-pack", "allow"],
  ["POST", "https://github.com/a/b/git-upload-pack?service=git-receive-pack", "deny"],
  ["GET", "https://github.com/o/r/info/refs", "allow"],
  ["GET", "https://github.com/o/r.git/info/refs?service=git-upload-pack", "allow"],
  ["GET", "https://github.com/o/r/info/refs?service=git-upload-pack&service=git-receive-pack", "deny"],
  ["GET", "https://github.com/o/r/info/refs?service=git-receive-pack&service=git-upload-pack", "deny"],
  ["GET", "https://github.com/o/r/info/refs?service=git-upload-pack&service=git-upload-pack", "deny"],
  ["GET", "https://github.com/o/r/info/refs?service=git-upload-archive", "deny"],
  ["GET", "https://github.com/o/r/info/refs?service=", "deny"],
  ["GET", "https://github.com/o/r/info/refs?%73ervice=git-receive-pack", "deny"],
  ["GET", "https://codeload.github.com/o/r/tar.gz/main", "allow"],
  ["GET", "https://raw.githubusercontent.com/o/r/main/README.md", "allow"],
  ["GET", "https://objects.githubusercontent.com/x", "allow"],
  ["POST", "https://raw.githubusercontent.com/o/r/main/x", "deny"],
  ["POST", "https://api.anthropic.com/v1/messages", "allow"],
  ["POST", "https://pypi.org/legacy/", "allow"],
  ["PUT", "https://files.pythonhosted.org/x", "allow"],
];

for (const [method, url, action] of TABLE) {
  test(`${method} ${url} is ${action === "allow" ? "allowed" : "denied"}`, async () => {
    const { filter, decisions } = githubReadOnly();

    const decision = await filter(new Request(url, { method }));

    assert.equal(decision.action, action);
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0]?.action, action);
  });
}

test("a denial names the method and path, and the decision keeps the query", async () => {
  const { filter, decisions } = githubReadOnly();

  const decision = await filter(new Request("https://github.com/o/r/info/refs?service=git-receive-pack"));

  assert.deepEqual(decision, { action: "deny", reason: "GitHub is read-only in this sandbox: GET /o/r/info/refs" });
  assert.deepEqual(decisions, [
    { action: "deny", method: "GET", host: "github.com", path: "/o/r/info/refs", query: "?service=git-receive-pack" },
  ]);
});

test("a GET to GitHub with a body the filter was not shown is denied", async () => {
  const { filter } = githubReadOnly();
  const info: RequestInfo = { unshownBody: async () => true };

  assert.equal((await filter(new Request("https://api.github.com/x"), info)).action, "deny");
  assert.equal((await filter(new Request("https://api.github.com/x"), { unshownBody: async () => false })).action, "allow");
});

test("the host the proxy sends to decides, not the one the client spelled", async () => {
  const { filter } = githubReadOnly();
  const info: RequestInfo = { target: { host: "api.github.com", port: 443 } };

  const decision = await filter(new Request("https://example.org/repos", { method: "POST" }), info);

  assert.equal(decision.action, "deny");
});

test("the filter appends each decision in order", async () => {
  const { filter, decisions } = githubReadOnly();

  await filter(new Request("https://github.com/o/r"));
  await filter(new Request("https://github.com/o/r", { method: "DELETE" }));

  assert.deepEqual(decisions.map((d) => d.action), ["allow", "deny"]);
});
