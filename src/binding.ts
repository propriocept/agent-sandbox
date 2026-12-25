// The profile binding: a hash of the Seatbelt profile and the configuration a sandbox runs under,
// so that `run --expect-profile <hash>` starts a command only under the profile a probe checked.
// The library writes the configuration's paths into the profile text, which it builds in memory
// for each command, so the hash is taken from the text itself: what `wrapWithSandbox()` would run.
// What differs between two starts of the same profile is normalised away: the log tag (random
// per process, and carrying the command), the proxy ports, the random part of the folder the
// runtime writes its TLS-terminating CA to for each start (`srt-ca-XXXXXX`, a read allow of two
// files), and the run folder, which the probe makes for itself. The launcher's working folder, from which the library derives some denies,
// is the checkout for both `run` and `probe` (`start` in `sandbox.ts`), so it is not normalised.
//
// On Linux the text is not the policy alone: the library turns it into mounts of the files that
// exist when a command is wrapped, each `.env` file among them, so two wraps of one profile differ
// with the disk. There the hash is taken from the configuration, from which the library derives
// the mounts, and from the isolation each wrapped command has (`isolation`): the namespaces, the
// capabilities and the seccomp helper.

import { createHash } from "node:crypto";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { isolation } from "./linux.ts";
import { thisPlatform } from "./platform.ts";
import { unwrapped, wrap } from "./sandbox.ts";
import { split } from "./shell.ts";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** The Seatbelt profile in a command `wrapWithSandbox()` returned: the word after `sandbox-exec -p`. */
export function profileText(wrapped: string): string {
  const words = split(wrapped);
  const at = words.indexOf(SANDBOX_EXEC);
  const profile = at === -1 || words[at + 1] !== "-p" ? undefined : words[at + 2];
  if (profile === undefined) throw new Error(`no ${SANDBOX_EXEC} -p <profile> in the wrapped command`);
  return profile;
}

/** `text` as the library writes it into a regular expression of the profile. */
function asRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Each spelling of `runDir` in a profile: as it is, in a string literal, in a regular expression. */
function spellings(runDir: string): string[] {
  const unquoted = (text: string) => JSON.stringify(text).slice(1, -1);
  return [...new Set([unquoted(asRegex(runDir)), asRegex(runDir), unquoted(runDir), runDir])];
}

/** The profile text with what differs between two starts of the same profile replaced by a name. */
export function normalised(profile: string, runDir: string): string {
  let text = profile
    .replace(/CMD64_[^"\s]*?_END__[A-Za-z0-9]+_SBX/g, "<log-tag>")
    .replace(/localhost:\d+/g, "localhost:<port>")
    .replace(/\/srt-ca-[A-Za-z0-9]{6}\//g, "/srt-ca-<random>/");
  for (const spelling of spellings(runDir)) text = text.replaceAll(spelling, "<run-dir>");
  return text;
}

/** The configuration as data: the request filter, a function, only by its presence. */
function configText(config: SandboxRuntimeConfig, runDir: string): string {
  const text = JSON.stringify(config, (_key, value: unknown) => (typeof value === "function" ? "<function>" : value));
  return text.replaceAll(JSON.stringify(runDir).slice(1, -1), "<run-dir>");
}

/** The binding of a normalised profile and its configuration: `sha256:` and 64 hex digits. */
export function bindingOf(profile: string, config: SandboxRuntimeConfig, runDir: string): string {
  const hash = createHash("sha256");
  hash.update(normalised(profile, runDir));
  hash.update("\n");
  hash.update(configText(config, runDir));
  return `sha256:${hash.digest("hex")}`;
}

/** The binding of the sandbox this process started with `config`, whose run folder is `runDir`; wrapped as every command is (`wrap`). */
export async function profileBinding(config: SandboxRuntimeConfig, runDir: string): Promise<string> {
  const wrapped = await wrap("true");
  try {
    return bindingOf(thisPlatform() === "linux" ? isolation(wrapped) : profileText(wrapped), config, runDir);
  } finally {
    unwrapped();
  }
}

export const BINDING = /^sha256:[0-9a-f]{64}$/;
