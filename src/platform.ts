// The platforms agent-sandbox confines a command on: macOS, through the runtime's Seatbelt backend,
// and Linux, through its bubblewrap backend. Its profiles are written and tested for these two, and
// nothing has checked them on another.

export type Platform = "darwin" | "linux";

/** Why agent-sandbox cannot run on `platform`, or `undefined` when it can. */
export function platformProblem(platform: string): string | undefined {
  if (platform === "darwin" || platform === "linux") return undefined;
  return `agent-sandbox runs on macOS and Linux only, not on ${platform}`;
}

/** This machine's platform; throws on one agent-sandbox does not run on. */
export function thisPlatform(): Platform {
  const { platform } = process;
  if (platform === "darwin" || platform === "linux") return platform;
  throw new Error(platformProblem(platform));
}
