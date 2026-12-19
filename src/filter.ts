// The GitHub read-only request filter. The proxy asks it about every HTTP request it can see
// into, which with `tlsTerminate` includes HTTPS. On a GitHub host it lets through reading
// (GET and HEAD) and fetching over Git (POST to `.../git-upload-pack`), and refuses the rest,
// a push above all: Git asks for `info/refs?service=git-receive-pack` before it sends anything,
// so a push is refused before any authentication. Other allowed hosts pass. Source: the spike
// launcher of the builder-sandbox recommendation, appendix A, tried live with srt 0.0.83.

import type { FilterRequestCallback, RequestDecision, RequestInfo } from "@anthropic-ai/sandbox-runtime";

/** The GitHub hosts the sandbox may read from. Not `gist.github.com`, not `uploads.github.com`. */
export const GITHUB_READ_HOSTS: readonly string[] = [
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "raw.githubusercontent.com",
];

/** One request the filter judged, kept so the probe can see what was refused. */
export type Decision = {
  action: "allow" | "deny";
  method: string;
  host: string;
  path: string;
  query: string;
};

/** Whether a request to a GitHub host only reads, judged from its method and URL alone. */
export function readsOnly(method: string, url: URL): boolean {
  const read =
    (method === "GET" || method === "HEAD") &&
    url.searchParams.get("service") !== "git-receive-pack";
  const fetch = method === "POST" && url.pathname.endsWith("/git-upload-pack");
  return read || fetch;
}

/** The filter, and the list it appends each decision to. */
export function githubReadOnly(): { filter: FilterRequestCallback; decisions: Decision[] } {
  const decisions: Decision[] = [];
  const filter = async (request: Request, info?: RequestInfo): Promise<RequestDecision> => {
    const url = new URL(request.url);
    // The host the proxy is sending to, which the client cannot spell otherwise; the URL's host
    // comes from what the client sent.
    const host = (info?.target?.host ?? url.hostname).toLowerCase();
    const method = request.method.toUpperCase();
    let allow = true;
    if (GITHUB_READ_HOSTS.includes(host)) {
      // A GET or HEAD that carries a body is not one the filter has seen whole.
      allow = readsOnly(method, url) && !(info?.unshownBody !== undefined && (await info.unshownBody()));
    }
    decisions.push({ action: allow ? "allow" : "deny", method, host, path: url.pathname, query: url.search });
    if (allow) return { action: "allow" };
    return { action: "deny", reason: `GitHub is read-only in this sandbox: ${method} ${url.pathname}` };
  };
  return { filter, decisions };
}
