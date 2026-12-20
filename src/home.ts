// The home the profile denies. It comes from the user database, never from $HOME: a launcher
// started with another $HOME would otherwise deny that folder and leave the real home readable.
// A $HOME that names another folder is refused, so a caller that set one learns it went unused.

import { realpathSync } from "node:fs";
import { userInfo } from "node:os";

/** The home of the user running the launcher, with links resolved. */
export function userHome(): string {
  return realpathSync(userInfo().homedir);
}

/** Why `$HOME`, as `envHome`, cannot stand beside the user's home `home`; undefined when it can. */
export function homeProblem(envHome: string | undefined, home: string): string | undefined {
  if (envHome === undefined || envHome === "") return undefined;
  let resolved: string;
  try {
    resolved = realpathSync(envHome);
  } catch {
    return `$HOME ${envHome} does not exist; the user's home is ${home}`;
  }
  return resolved === home ? undefined : `$HOME is ${envHome}, not the user's home ${home}`;
}
