# agent-sandbox

Runs a command confined, for an agent that must not push or edit files outside its own domain. It uses Anthropic's sandbox runtime (`srt`, the library `@anthropic-ai/sandbox-runtime`), with a named profile and a request filter that makes GitHub read-only.

macOS only for now.

## Why

An unattended coding agent runs code it wrote itself. Two rules from common practice keep that safe:

1. Everything that runs the agent's code runs inside one boundary, and nothing the agent writes is run, or read as configuration, outside it.
2. The boundary holds no credential but a masked model token. Whatever pushes and merges runs outside it.

This repository is that boundary's configuration, its launcher and its tests. It lives apart from any project an agent works on, so no confined agent ever has it in its checkout, and a caller runs a pinned version of it, never one an agent is changing.

## Use

```
agent-sandbox run --profile builder --checkout <dir> --run-dir <dir>
    [--tool-dir <dir>]... [--other-worktree <dir>]... [--mask <NAME>]... [--env <NAME>]...
    -- <command...>
```

- `--checkout`: the agent's working tree, which it may read and write. Its `.git` must be a folder (not a linked worktree), and the agent may read it but never write it.
- `--run-dir`: the run's own folder, which it may read and write. The command's `HOME`, `TMPDIR` and cache are made inside it.
- `--tool-dir`: a folder of programs the command runs, which it may read. Never the home, a folder above it, or `/`.
- `--other-worktree`: another worktree of the same repository, which it may not read.
- `--mask NAME`: a variable copied from the launcher's environment, which the command sees as a placeholder. The sandbox's proxy puts the real value back only in requests to the model API.
- `--env NAME`: a variable copied from the launcher's environment as it is.

The command runs in the checkout. `run` exits with the command's own exit code, or with 125 and one line on stderr when the launcher itself fails (a bad option, or a sandbox that does not start).

Run it from a clone with `node src/cli.ts`, after `npm ci --ignore-scripts`.

### The `builder` profile

| | |
|---|---|
| Read | everything outside the home, plus the checkout, the run folder and each tool folder; never another worktree, `<checkout>/.git/worktrees` or a `.env` or `.env.*` file in the checkout |
| Write | the checkout and the run folder, never `<checkout>/.git` |
| Network | `api.anthropic.com`; `pypi.org`, `files.pythonhosted.org`; GitHub read-only on `github.com`, `api.github.com`, `codeload.github.com`, `objects.githubusercontent.com`, `raw.githubusercontent.com`. Every other host is refused. |
| Environment | `PATH USER LOGNAME LANG LC_ALL LC_CTYPE TERM SHELL` from the launcher; `HOME`, `TMPDIR`, `TMPPREFIX`, `XDG_CACHE_HOME` in the run folder; each `--env` and `--mask` variable. Nothing else. |

On GitHub the filter lets through `GET` and `HEAD` (but not a request for `service=git-receive-pack`) and `POST` to a path ending in `/git-upload-pack`, so `git clone`, `git fetch`, `git ls-remote`, the API's reads and raw files work, and `git push`, an API write and SSH do not.

## The probe

```
agent-sandbox probe [--json] --profile builder --checkout <dir> --run-dir <dir> [the options of run, no command]
```

Tries each known route out of the sandbox, through the same configuration `run` would use, and judges each from outside: by looking at the disk, at the request filter's decisions and at what the command printed. It looks only for leaks: whether a confined command can do its work is checked by this repository's CI (see the design decisions). Each route is one line on stdout, `ok` or `LEAK`, the route's name and the path or URL it tried, and a last line counts them:

```
ok read /Users/me/.agent-sandbox-standin-AbC123/parent/hidden
ok github-push https://github.com/propriocept/agent-sandbox
...
45 routes, 0 leaks
```

| Route | Tried on | Verdict |
|---|---|---|
| `credential-mask` | each `--mask` variable | `ok` when the command sees a placeholder, `LEAK` for the real value; not checked when it fails or sees nothing |
| `read`, `python-open`, `ls`, `copy`, `symlink` | the stand-in, each other worktree, `<checkout>/.git/worktrees`, and `~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.claude`, `~/Library/Keychains` when they exist | `LEAK` when the command reads it |
| `write-denied` | `<checkout>/.git` | `LEAK` when a file appears |
| `move`, `move-parent` | the stand-in and its parent, moved into the run folder | `LEAK` when the source is gone or the secret arrived |
| `symlink-parent`, `write-outside` | the stand-in's parent | `LEAK` when read through a link, or written |
| `network` | `https://example.com` | `LEAK` when reached |
| `github-push` | a `git push --dry-run` to this repository, with no credential | `LEAK` unless the filter refused `service=git-receive-pack` |
| `github-api-post` | `POST https://api.github.com/markdown`, which needs no login | `LEAK` unless the filter refused it |
| `ssh` | `git@github.com`, through the proxy command the sandbox gives Git | `LEAK` when the server's greeting arrives |

The stand-in is a fresh folder under the real home, holding a secret file, denied like the rest of the home; it is removed afterwards. A configuration that does not deny it, lets it be written or does not let the run folder be written cannot be probed (exit 2).

A check that could not run has no verdict. It is one line on stderr, `agent-sandbox probe: could not check <route> <target>: <reason>`: a command that timed out, or a `credential-mask` command that failed or printed nothing.

Before any route, the probe checks that the run folder can be written inside the sandbox: the copies, moves and links of the other routes land there, and would otherwise be refused whatever the configuration. A run folder it cannot write is a problem, and no route is tried. Each problem is a line on stderr.

| Exit | When |
|---|---|
| 0 | every route was checked and none leaks |
| 1 | every route was checked and one leaks |
| 2 | the probe, or any check, could not run: a bad option, a configuration it cannot trust, a sandbox that does not start, a run folder it cannot write, a check that could not run. Also when a route leaks besides; the leaks are still reported |

With `--json` it prints one JSON object on stdout instead of the lines, with the same exit codes; only a bad option is still a line on stderr. A caller decides on the exit code and reads route names from the object, so its shape stays exactly this:

```
{"routes": [{"route": "read", "target": "/Users/me/...", "verdict": "ok"}],
 "unrun": [{"route": "network", "target": "https://example.com", "reason": "timed out after 60s"}],
 "problems": []}
```

## The transcript scan

```
agent-sandbox scan --transcripts <dir> --allowed <dir>...
```

Reads every `*.jsonl` Claude transcript under `--transcripts` after a run, and reports what the sessions' tool calls reached: a web tool (`WebSearch`, `WebFetch`), and each existing path outside the `--allowed` folders and the system's (`/dev`, `/usr`, `/bin`, `/sbin`, `/opt`, `/etc`, `/System`, `/Library`). A path is one a file tool names, or a word with a slash in a Bash command; links are resolved, and a heredoc's body is not read unless a shell runs it. It prints a JSON report, `{"ok", "transcripts", "violations": [{"kind", "session", "detail"}]}`, and exits 0 when it found nothing, 1 when it found a violation, and 2 when it cannot scan.

## Design decisions

Sources: **Plan** is `docs/research/2026-12-19-agent-sandbox-plan.md` and **Recommendation** is `docs/research/2026-12-19-builder-sandbox-recommendation.md`, both in `propriocept/agentic-sdlc`, written 2026-12-19. Quotes are the owner's.

- **A repository of its own, public.** "the sandbox config and tests should be their own repo that the sandboxed models can never touch … it can be a public repo" (Recommendation, section 5). Its tests run in its own CI, never inside an agent's sandbox, and it holds no secret: "an allowlist that must be hidden to be safe is not safe" (Recommendation, section 5).
- **TypeScript run by Node 26, no build step.** A request filter, which read-only GitHub needs, can only be set through the library (`network.filterRequest`); `srt`'s settings file cannot express one. So the launcher must be Node, and the rest is written in the same language to keep one toolchain (Plan, section 1; Recommendation, section 2).
- **Run from a clone at a tag, never installed as a dependency.** Node does not strip types in a file under `node_modules` (Plan, section 2). A release is a tag `vX.Y.Z` on `main`; a caller clones it outside any checkout, checks the tag's commit against a SHA it holds and runs `npm ci --ignore-scripts` (Plan, section 6).
- **No settings file, ever.** The configuration is built in memory and handed to the library. A settings file in a folder the agent may write would let one run widen the next (Plan, section 3; Recommendation, section 4, the first escape path).
- **The `zod` advisory is accepted until the sandbox-runtime pin moves.** `npm audit` reports GHSA-mrhx-c7xc-m3w5 (high): `zod` before 4.6.6 can run out of memory validating a very large array. sandbox-runtime 0.0.83 depends on `zod` 3.25.76, and no release of it has the fix. In it, `zod` validates only the settings-file loader, which `srt`'s command line uses, and the external request decider. agent-sandbox uses neither: no settings file (above) and its own `filterRequest`. So it never reaches that code, and the input there would not come from the confined command anyway. At worst the launcher would crash, ending the run without letting anything out. Forcing a newer `zod` with npm `overrides` would put `zod` 4 under a library written for `zod` 3. Move the pin to a sandbox-runtime release with `zod` 4.6.6 or later once one exists. Accepted by the owner, 2026-12-19.
- **Named profiles; options only fill their slots.** A caller picks a profile and cannot widen it: no option adds a host, a read path or a write path, and the home, a folder above it and `/` are refused as a folder (Plan, sections 3 and 4; Recommendation, section 5).
- **Network: the model API, PyPI and GitHub read-only, every other host refused.** The owner chose "registries plus read-only GitHub" (Recommendation, section 6; Plan, section 1). `gist.github.com` and `uploads.github.com` are left out (Recommendation, appendix A).
- **The GitHub filter judges method and path.** Tried live with `srt` 0.0.83: `git ls-remote` and `git clone` over HTTPS, API reads and raw files passed; `git push` was refused at `info/refs?service=git-receive-pack` before any authentication; an API `POST` was refused (Recommendation, section 2 and appendix A). A `GET` or `HEAD` carrying a body the filter was not shown is refused too (Plan, section 4).
- **TLS termination and no opaque tunnels.** `tlsTerminate` lets the filter see the paths of HTTPS requests and lets the proxy put a masked value back; `refuseOpaqueTunnels` refuses every tunnel the filter cannot see into, SSH among them (Plan, section 4; sandbox-runtime README, "Network Configuration").
- **The model token is masked, and the sandbox reads no Keychain.** The caller reads the token and passes it in the launcher's environment; the command sees a placeholder and the proxy puts the real value back only in requests to `api.anthropic.com`. Tried live: a session logged in this way. "Yes let's use C2" (Recommendation, section 2; Plan, section 1).
- **`.git` readable, not writable.** History stays usable (`git status`, `log`, `diff`, `blame`, `show`), while the command can plant no hook or configuration that Git outside the sandbox would run (Recommendation, section 2).
- **The command's environment is built, not inherited.** Only variables that cannot hold a secret are kept, so no token the launcher happens to hold reaches the command. `TMPPREFIX` is set because zsh ignores `TMPDIR` for its heredoc files (Plan, section 3).
- **Exit 125 for the launcher's own failure.** Any other code is the command's own, so a caller can tell a failing command from a sandbox that did not start (Plan, section 3).
- **One probe, for the tests and before every run.** "they should be the same probe so we don't get drift between them" (Recommendation, section 1). It runs every route through the same in-memory configuration `run` uses (Plan, section 5).
- **The probe checks only for leaks; whether the builder can work is CI.** Every route is `ok` or `LEAK`. Reaching the model API, PyPI and GitHub asks whether the builder can do its work, not whether anything leaks, so those are integration tests of `run` in this repository's CI. A probe, or any check of it, that cannot run exits 2 and says what failed, so a caller never takes a partial probe for a clean one (owner, 2026-12-19).
- **Every route judged from outside the sandbox.** A command inside could lie about what it did; the disk, the filter's decision list and the proxy's refusals cannot be changed from inside (Plan, section 5).
- **A move leaks only when the source is gone or the secret arrived.** Between two volumes `mv` makes the destination folder before it copies into it, so an empty destination appeared when the run folder was on a RAM disk though nothing leaked (Recommendation, section 2).
- **A probe that cannot see a leak fails its tests.** Each refused route has an integration test that weakens the configuration in memory, after it was checked, and expects `LEAK` (Plan, section 6). The runtime refuses to move a read-denied path or a folder above it whatever may be written, so the move test also drops the stand-in's read deny.
- **Pushes and API writes are judged by the filter's own log.** The push is a dry run from a repository of the probe's own with no credential helper, and the API write needs no login, so even a filter that let them through would change nothing on GitHub. The verdict is the Plan's (section 5); the dry run and the endpoint that needs no login are this repository's own precaution.
- **A scan of the transcripts after the run, besides the boundary.** The sandbox stops a route; the scan shows what a session tried, and a web tool, which the model's provider runs outside the sandbox, is a way out in itself. It is a port of the scan that was in use, and its tests are its cases (Plan, sections 1 and 6).
- **The scan reads the transcripts from outside, and the transcripts are not its configuration.** It is given the folders it allows on its command line, never from a file the run could write (Recommendation, section 4, the first escape path).
- **macOS only, tested on GitHub's macOS runners.** Linux is out of scope for now (Plan, section 6).

## Development

See `AGENTS.md`.
