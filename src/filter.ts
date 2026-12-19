// The GitHub read-only request filter. The proxy asks it about every HTTP request it can see
// into, which with `tlsTerminate` includes HTTPS. On a GitHub host it lets through reading
// (GET and HEAD) and fetching over Git (POST to `github.com/<owner>/<repo>/git-upload-pack`),
// and refuses the rest, a push above all: Git asks for `info/refs?service=git-receive-pack`
// before it sends anything, so a push is refused before any authentication. Other allowed hosts
// pass. Source: the spike launcher of the builder-sandbox recommendation, appendix A, tried live
// with srt 0.0.83.
//
// The fetch POST is matched exactly, host and path, because GitHub routes a POST to PATCH
// routes: tried live, a POST to `api.github.com/repos/o/r/git/refs/heads/git-upload-pack`
// answers as "update a reference", so a rule on the path's end alone let API writes through.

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

/** The one path Git fetches by POST: `/<owner>/<repo>/git-upload-pack`, the repo maybe ending `.git`. */
const UPLOAD_PACK_PATH = /^\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/git-upload-pack$/;

/** Whether a request to the GitHub host `host` only reads, judged from its method and URL alone. */
export function readsOnly(method: string, host: string, url: URL): boolean {
  // Git names the service it wants in `service`: one value, and only the fetching one. A second
  // value is refused, since the filter and GitHub might each read a different one.
  const services = url.searchParams.getAll("service");
  if (services.length > 1 || services.some((service) => service !== "git-upload-pack")) return false;
  const read = method === "GET" || method === "HEAD";
  const fetch = method === "POST" && host === "github.com" && UPLOAD_PACK_PATH.test(url.pathname);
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
      allow = readsOnly(method, host, url) && !(info?.unshownBody !== undefined && (await info.unshownBody()));
    }
    decisions.push({ action: allow ? "allow" : "deny", method, host, path: url.pathname, query: url.search });
    if (allow) return { action: "allow" };
    return { action: "deny", reason: `GitHub is read-only in this sandbox: ${method} ${url.pathname}` };
  };
  return { filter, decisions };
}
