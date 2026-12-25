import assert from "node:assert/strict";
import { test } from "node:test";
import { platformProblem } from "../src/platform.ts";

for (const platform of ["darwin", "linux"]) {
  test(`${platform} has no platform problem`, () => {
    assert.equal(platformProblem(platform), undefined);
  });
}

for (const platform of ["win32", "freebsd"]) {
  test(`${platform} is refused with one line naming it`, () => {
    assert.equal(platformProblem(platform), `agent-sandbox runs on macOS and Linux only, not on ${platform}`);
  });
}
