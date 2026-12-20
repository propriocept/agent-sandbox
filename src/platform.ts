// agent-sandbox confines a command on macOS only: its profiles are written and tested for the
// runtime's Seatbelt backend, and nothing has checked them on another.

/** Why agent-sandbox cannot run on `platform`, or `undefined` when it can. */
export function platformProblem(platform: string): string | undefined {
  if (platform === "darwin") return undefined;
  return `agent-sandbox runs on macOS only, not on ${platform}`;
}
