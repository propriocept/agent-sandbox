import assert from "node:assert/strict";
import { test } from "node:test";
import { platformProblem } from "../src/platform.ts";

test("macOS has no platform problem", () => {
  assert.equal(platformProblem("darwin"), undefined);
});

for (const platform of ["linux", "win32", "freebsd"]) {
  test(`${platform} is refused with one line naming it`, () => {
    assert.equal(platformProblem(platform), `agent-sandbox runs on macOS only, not on ${platform}`);
  });
}
