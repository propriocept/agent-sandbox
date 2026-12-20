// The whole environment of a confined command: the harmless variables of the launcher's, a home,
// temp folder and cache of the run's own, and the variables the caller names. Nothing else of the
// launcher's environment, so no token it happens to hold reaches the command.

import path from "node:path";

/** What of the launcher's environment a command keeps: nothing that can hold a secret. */
export const PASSED_ENV: readonly string[] = ["PATH", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "SHELL"];

/** The variables the launcher sets itself, which `--env` and `--mask` cannot name. */
export const OWN_ENV: readonly string[] = ["HOME", "TMPDIR", "TMPPREFIX", "XDG_CACHE_HOME"];

/**
 * The run folder's own folders: the command's home, temp folder and cache, which its environment
 * points into, and the launcher's own temp folder (`launcherEnv` in `sandbox.ts`).
 */
export function runFolders(runDir: string): { home: string; tmp: string; cache: string; launcherTmp: string } {
  return {
    home: path.join(runDir, "home"),
    tmp: path.join(runDir, "tmp"),
    cache: path.join(runDir, "cache"),
    launcherTmp: path.join(runDir, "launcher-tmp"),
  };
}

/** Why `--env` and `--mask` names cannot be used; empty when they can. */
export function envProblems(launcher: Readonly<Record<string, string | undefined>>, names: readonly string[], masks: readonly string[]): string[] {
  const problems: string[] = [];
  for (const name of [...names, ...masks]) {
    if (OWN_ENV.includes(name) || PASSED_ENV.includes(name)) problems.push(`${name} is set by the launcher`);
  }
  for (const name of masks) {
    if (names.includes(name)) problems.push(`${name} is both passed and masked`);
    if (!launcher[name]) problems.push(`--mask ${name} is not set in the launcher's environment`);
  }
  return problems;
}

/**
 * The command's environment. `names` are copied from the launcher's environment when set; so
 * are `masks`, whose value the sandbox then replaces with a placeholder.
 */
export function commandEnv(
  launcher: Readonly<Record<string, string | undefined>>,
  runDir: string,
  names: readonly string[] = [],
  masks: readonly string[] = [],
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of [...PASSED_ENV, ...names, ...masks]) {
    const value = launcher[name];
    if (value !== undefined) env[name] = value;
  }
  const { home, tmp, cache } = runFolders(runDir);
  env["HOME"] = home;
  env["TMPDIR"] = tmp;
  // zsh ignores TMPDIR: its heredoc temp file goes to $TMPPREFIX, by default /tmp/zsh.
  env["TMPPREFIX"] = path.join(tmp, "zsh");
  env["XDG_CACHE_HOME"] = cache;
  return env;
}
