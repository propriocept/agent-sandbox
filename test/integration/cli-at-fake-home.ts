// The CLI as the integration tests run it: the home the profile denies is $HOME, which each test
// sets to a fake home. The real CLI takes the home from the user database and refuses a $HOME that
// names another folder, so it cannot be pointed at a fake home; this is the one entry that can.

import "./ci-only.ts";
import { realpathSync } from "node:fs";
import { flushed, main } from "../../src/cli.ts";

const home = process.env["HOME"];
if (home === undefined) throw new Error("the tests set $HOME to a fake home");
const code = await main(process.argv.slice(2), () => realpathSync(home));
await flushed();
process.exit(code);
