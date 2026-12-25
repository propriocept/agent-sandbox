// Reading the command the runtime's Linux backend writes: `bwrap <options> -- <shell> -c <script>`,
// where the script starts the relays to the proxy and then the command under the seccomp helper.

import { split } from "./shell.ts";

/** bubblewrap's options every confined command must have, each with its value when it takes one. */
const REQUIRED: readonly (readonly string[])[] = [
  ["--new-session"],
  ["--die-with-parent"],
  ["--unshare-net"],
  ["--unshare-pid"],
  ["--unshare-user"],
  ["--cap-drop", "ALL"],
  ["--proc", "/proc"],
  ["--dev", "/dev"],
];

/** The runtime's helper that refuses Unix sockets and mount changes, by its file name. */
const SECCOMP_HELPER = /\/apply-seccomp['"\s]/;

/**
 * The isolation of a wrapped Linux command, one part a line: the namespaces, the capabilities and
 * the seccomp helper, without the mounts, which differ with what is on the disk. Throws, naming
 * the part, when one the profile relies on is missing.
 */
export function isolation(wrapped: string): string {
  const words = split(wrapped);
  const end = words.indexOf("--");
  if (end === -1) throw new Error("the sandbox runtime's wrapped command has no -- before the command");
  const options = words.slice(0, end);
  const script = words.slice(end + 1).join(" ");
  const parts = REQUIRED.map((option) => {
    if (!options.some((word, i) => word === option[0] && (option.length === 1 || options[i + 1] === option[1]))) {
      throw new Error(`the sandbox runtime's wrapped command has no ${option.join(" ")}`);
    }
    return option.join(" ");
  });
  if (!SECCOMP_HELPER.test(script)) throw new Error("the sandbox runtime's wrapped command does not run its seccomp helper");
  const added = options.flatMap((word, i) => (word === "--cap-add" ? [`--cap-add ${options[i + 1] ?? ""}`] : []));
  return [...parts, ...added, "apply-seccomp"].join("\n");
}
