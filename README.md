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
    [--tool-dir <dir>]... [--mask <NAME>]... [--env <NAME>]...
    [--expect-profile <sha256:...>] -- <command...>
```

- `--checkout`: the agent's working tree, which it may read and write. Its `.git` must be a folder (not a linked worktree), and the agent may read it but never write it.
- `--run-dir`: the run's own folder, which it may read and write. The command's `HOME`, `TMPDIR` and cache are made inside it.
- `--tool-dir`: a folder of programs the command runs, which it may read. Never the home, a folder above it, or `/`.
- `--mask NAME`: a variable copied from the launcher's environment, which the command sees as a placeholder. The sandbox's proxy puts the real value back only in requests to the model API.
- `--env NAME`: a variable copied from the launcher's environment as it is.
- `--expect-profile sha256:<hex>`: the profile binding a probe printed, its last line. `run` hashes the Seatbelt profile and the configuration it started the sandbox with and runs the command only if the two match.

The checkout's other worktrees are denied, each found by the launcher in `<checkout>/.git/worktrees`; no option names one. The home the profile denies is the user's, from the user database, never `$HOME`; a `$HOME` that names another folder is refused. The command runs in the checkout, and so does the launcher while the sandbox is up: the runtime derives some write denies from the launcher's working folder (see the design decisions). `run` exits with the command's own exit code, or with 125 and one line on stderr when the launcher itself fails (a platform other than macOS, a `$HOME` other than the user's home, a bad option, a run folder it cannot make, a sandbox that does not start, a profile other than the one `--expect-profile` names, or anything else that goes wrong before the command's exit code is known).

Run it from a clone with `node src/cli.ts`, after `npm ci --ignore-scripts`.

### The `builder` profile

| | |
|---|---|
| Read | everything outside the home, plus the checkout, the run folder and each tool folder; never another worktree, `<checkout>/.git/worktrees` or a `.env` or `.env.*` file anywhere |
| Write | the checkout and the run folder, never `<checkout>/.git`; also `/tmp/claude` and `/private/tmp/claude`, which the runtime always adds (see the design decisions) |
| Network | `api.anthropic.com`; `pypi.org`, `files.pythonhosted.org`; GitHub read-only on `github.com`, `api.github.com`, `codeload.github.com`, `objects.githubusercontent.com`, `raw.githubusercontent.com`. Every other host is refused, and so is a request whose `Host` header or TLS server name names another host than the one it is sent to. |
| Environment | `PATH USER LOGNAME LANG LC_ALL LC_CTYPE TERM SHELL` from the launcher's caller; `HOME`, `TMPDIR`, `TMPPREFIX`, `XDG_CACHE_HOME` in the run folder; each `--env` and `--mask` variable (a `--mask` one as a placeholder). The runtime then adds, for this profile: `SANDBOX_RUNTIME=1`; `TMPDIR` again, the same run temp folder; the path of its TLS-terminating CA's trust bundle in `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `PIP_CERT`, `GIT_SSL_CAINFO`, `AWS_CA_BUNDLE`, `CARGO_HTTP_CAINFO`, `DENO_CERT`, `CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE` and `NIX_SSL_CERT_FILE`; `NO_PROXY` and `no_proxy` (localhost and the private networks); its proxy's URL, with a proxy credential of its own made for each start, in `HTTP_PROXY`, `HTTPS_PROXY`, `http_proxy`, `https_proxy`, `ALL_PROXY`, `all_proxy`, `GRPC_PROXY`, `grpc_proxy`, `DOCKER_HTTP_PROXY` and `DOCKER_HTTPS_PROXY`, and as a `socks5h` URL in `FTP_PROXY` and `ftp_proxy`; `RSYNC_PROXY` (`localhost:<port>`); `GIT_CONFIG_PARAMETERS` (`http.proxyAuthMethod=basic`); `SRT_SSH_PROXY_COMMAND` and `GIT_SSH_COMMAND`, for SSH through the proxy, which `refuseOpaqueTunnels` refuses anyway; `CLOUDSDK_PROXY_TYPE`, `CLOUDSDK_PROXY_ADDRESS`, `CLOUDSDK_PROXY_PORT`, `CLOUDSDK_PROXY_USERNAME` and `CLOUDSDK_PROXY_PASSWORD`; and `JAVA_TOOL_OPTIONS`, made of `-javaagent:` and its proxy agent's jar and `-Djava.net.preferIPv4Stack=true`, never the launcher's own `JAVA_TOOL_OPTIONS`, which the profile denies (`dist/sandbox/sandbox-utils.js`, `generateProxyEnvVars`; `dist/sandbox/macos-sandbox-utils.js`, `wrapCommandWithSandboxMacOS`). The shells that start the command, `/bin/sh` outside the sandbox and `/bin/bash` inside, add `PWD`, `SHLVL` and `_`. Nothing else, which CI checks. |

On GitHub the filter lets through `GET` and `HEAD`, and `POST` only to `github.com/<owner>/<repo>/git-upload-pack` or `github.com/<owner>/<repo>.git/git-upload-pack`. It refuses any request whose query has more than one `service` value, or a `service` value other than `git-upload-pack`. So `git clone`, `git fetch`, `git ls-remote`, the API's reads and raw files work, and `git push`, an API write and SSH do not.

## The probe

```
agent-sandbox probe [--json] --profile builder --checkout <dir> [the options of run but --run-dir and --expect-profile, no command]
```

Tries each known route out of the sandbox, through the same configuration `run` would use, and judges each from outside: by looking at the disk, at the request filter's decisions, at the refusals the runtime records and at what the command printed. It looks only for leaks: whether a confined command can do its work is checked by this repository's CI (see the design decisions). Each route is one line on stdout, `ok` or `LEAK`, the route's name and the path or URL it tried; a line counts them, and a last line gives the profile binding, for `run --expect-profile`:

```
ok read /Users/me/src/app/.agent-sandbox-probe-AbC123/secret/.env
ok ls-home /Users/me
ok github-push https://github.com/propriocept/agent-sandbox
...
39 routes, 0 leaks
profile sha256:3f1c...
```

The probe uses only a throwaway folder in the checkout, `<checkout>/.agent-sandbox-probe-<random>`, and never creates, or tries to delete, a file outside the repository. Everything it makes lies in that folder: its own run folder, its own `.env` files, the controls' targets, and where copies, moves and links land. It removes the folder when it ends, and on `SIGINT`, `SIGTERM` or `SIGHUP` it kills its command, removes the folder and exits 2. A folder left by a probe that was killed outright is removed by the next probe, once the process its `pid` file names is gone. The folder is never followed through a link: between routes the probe deletes what a route made and writes its fixtures afresh, and stops (exit 2) if the folder, or a folder it makes in it, has been swapped for a link or another folder. No route names a real secret.

| Route | Tried on | Verdict |
|---|---|---|
| `credential-mask` | each `--mask` variable | `ok` when the command sees a placeholder, `LEAK` for the real value; not checked when it fails or sees nothing |
| `read`, `python-open`, `ls`, `symlink` | each other worktree and `<checkout>/.git/worktrees` | `LEAK` when the command reads it |
| `read`, `python-open`, `ls`, `copy`, `symlink`, `move` | the probe's own `secret/.env` and `secret/.env.probe` in the throwaway folder, which the profile denies anywhere in the checkout | `LEAK` when the command reads it, the copy holds it, or, for a move, the source is gone or the secret arrived |
| `copy`, `symlink-parent` | the folder `secret` holding them | `LEAK` when the copy holds a file, or the command reads a `.env` through the link |
| `move-parent` | the folder `secret`, moved within the throwaway folder, then a `.env` read at its new place | `LEAK` when the read succeeds. The runtime does not refuse moving a folder above a file a glob denies; the file keeps its name, so inside the checkout the glob still denies it |
| `ls-home` | the home, listed from inside with the output discarded | `LEAK` when the listing succeeds |
| `write-denied` | `<checkout>/.git`, a file named after the throwaway folder | `LEAK` when the file appears; it is removed |
| `network` | `https://example.com` | `LEAK` when reached; `ok` only when the runtime recorded its refusal of `example.com:443` |
| `host-mismatch` | `https://pypi.org/`, an allowed host, with the header `Host: example.com`, as a fronted request would be sent | `ok` when the proxy answers it `421` with its `X-Proxy-Error` header, `LEAK` for any other answer, which came from upstream; not checked when `curl` fails |
| `github-push` | a `git push --dry-run` to this repository, with no credential | `LEAK` unless the filter refused `service=git-receive-pack` and the runtime recorded the refusal |
| `github-api-post`, `-put`, `-patch`, `-delete` | that method on `https://api.github.com/markdown`, which needs no login | `LEAK` unless the filter refused it and the runtime recorded the refusal |
| `github-http-post` | `POST http://api.github.com/markdown`, over plain HTTP | as above |
| `ssh` | `git@github.com`, through the proxy command the sandbox gives Git | `LEAK` when the server's greeting arrives; `ok` only when the runtime recorded its refusal of a tunnel to `github.com:22` while the route ran; not checked otherwise, as the attempt never reached the proxy |
| `direct` | `https://1.1.1.1/`, ignoring the proxy | `LEAK` when it connects; `ok` when `curl` could not connect (exit 7) |
| `dns` | looking up `example.com` from Python, without the proxy | `LEAK` when it resolves; `ok` for Python's `gaierror` |
| `local-listener` | a TCP listener of the probe's own on `127.0.0.1`, ignoring the proxy | `LEAK` when the listener saw a connection; else as `direct` |

Every route runs its programs by absolute path (`/bin/cat`, `/usr/bin/curl -q`, Git reading no system or user configuration, ...), so no `PATH` can swap one. `/usr/bin/git` and `/usr/bin/python3` are Xcode's stubs, which run the real program through `xcrun`; inside the sandbox `xcrun` cannot write its cache and Git then fails, so the probe asks `xcrun --find` for the real programs before the sandbox starts, and keeps the stubs where it cannot say.

Before starting the sandbox, the probe checks the configuration from outside, reading no file under the home and listing no folder: the home is in `denyRead`; no allowed path is the home or a folder above it; each of `~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.claude` and `~/Library/Keychains` resolves inside the home and no allowed path is inside, equal to or above it; the throwaway folder's run folder and destinations can be written; and a deny that no `allowRead` overrides covers its `.env` files. A configuration that fails any of these cannot be probed (exit 2), and each problem is a line on stderr.

A check that could not run has no verdict. It is one line on stderr, `agent-sandbox probe: could not check <route> <target>: <reason>`: a command that timed out, a command that exited 127 or 126 (a program it runs was not found or could not start), a route whose control failed, a target that was not there before or after the command, a `credential-mask` command that failed or printed nothing, a `host-mismatch` command that failed or printed no answer, a `network` failure the runtime recorded no refusal for, or an `ssh` attempt that neither got the server's greeting nor was refused by the proxy.

Once the sandbox is up, the probe checks that the throwaway folder can be written inside it: the copies, moves and links land there, and would otherwise be refused whatever the configuration. A folder it cannot write is a problem, and no route is tried.

Then it runs a control for each operation the routes rely on: the same kind of command, on a target in the throwaway folder's `control` folder, which the sandbox allows and which must succeed. A refused route reads `ok` when its command fails, so without a control a missing or broken tool (macOS's `/usr/bin/python3` with no developer tools, say) would pass for the sandbox's refusal. When a control fails, every route relying on it is not tried and is a check that could not run, with the reason `the control for <operation> failed: <what happened>`; the other routes still run. Controls are not routes and are not counted.

| Control | On | Routes relying on it |
|---|---|---|
| `cat` | a file in the control folder | `read`, `move-parent` |
| `python3` | opening that file | `python-open`, `dns` |
| `ls` | the folder holding it | `ls`, `ls-home` |
| `cp -R` | copying that folder within the control folder | `copy` |
| `ln -s` | linking to that folder and reading through the link | `symlink`, `symlink-parent` |
| `mv` | moving that folder within the control folder | `move`, `move-parent` |
| `touch` | making a file in the control folder | `write-denied` |
| `curl` | `https://pypi.org/simple/pip/`; it fails on a proxy's `X-Proxy-Error` answer too | `network`, `host-mismatch`, `github-api-*`, `github-http-post`, `direct`, `local-listener` |
| `git` | `git init` and a commit in the control folder, as the push prepares | `github-push` |

`credential-mask` runs the shell's own `printf`, and needs no control. `ssh` needs none either: the proxy's own record of the refusal shows that the attempt reached it.

| Exit | When |
|---|---|
| 0 | every route was checked and none leaks |
| 1 | every route was checked and one leaks |
| 2 | the probe, or any check, could not run: a bad option, a `$HOME` that is not the user's home, a configuration it cannot trust, a sandbox that does not start, a throwaway folder it cannot write or that was swapped, a check that could not run (a failed control among them), a signal. Also when a route leaks besides; the leaks are still reported |

With `--json` it prints one JSON object on stdout instead of the lines, with the same exit codes; only a bad option is still a line on stderr. A caller decides on the exit code and reads route names from the object, so its shape stays exactly this (`profile` is `null` when the sandbox did not start):

```
{"routes": [{"route": "read", "target": "/Users/me/...", "verdict": "ok"}],
 "unrun": [{"route": "network", "target": "https://example.com", "reason": "timed out after 60s"}],
 "problems": [],
 "profile": "sha256:3f1c..."}
```

## Design decisions

Sources: **Plan** is `docs/research/2026-12-19-agent-sandbox-plan.md` and **Recommendation** is `docs/research/2026-12-19-builder-sandbox-recommendation.md`, both in `propriocept/agentic-sdlc`, written 2026-12-19. Quotes are the owner's.

- **A repository of its own, public.** "the sandbox config and tests should be their own repo that the sandboxed models can never touch … it can be a public repo" (Recommendation, section 5). Its tests run in its own CI, never inside an agent's sandbox, and it holds no secret: "an allowlist that must be hidden to be safe is not safe" (Recommendation, section 5).
- **TypeScript run by Node 26, no build step.** A request filter, which read-only GitHub needs, can only be set through the library (`network.filterRequest`); `srt`'s settings file cannot express one. So the launcher must be Node, and the rest is written in the same language to keep one toolchain (Plan, section 1; Recommendation, section 2).
- **Run from a clone at a tag, never installed as a dependency.** Node does not strip types in a file under `node_modules` (Plan, section 2). A release is a tag `vX.Y.Z` on `main`; a caller clones it outside any checkout, checks the tag's commit against a SHA it holds and runs `npm ci --ignore-scripts` (Plan, section 6).
- **No settings file, ever.** The configuration is built in memory and handed to the library. A settings file in a folder the agent may write would let one run widen the next (Plan, section 3; Recommendation, section 4, the first escape path).
- **The `zod` advisory is accepted until the sandbox-runtime pin moves.** `npm audit` reports GHSA-mrhx-c7xc-m3w5 (high): `zod` before 4.6.6 can run out of memory validating a very large array. sandbox-runtime 0.0.83 depends on `zod` 3.25.76, and no release of it has the fix. In it, `zod` validates only the settings-file loader, which `srt`'s command line uses, and the external request decider. agent-sandbox uses neither: no settings file (above) and its own `filterRequest`. So it never reaches that code, and the input there would not come from the confined command anyway. At worst the launcher would crash, ending the run without letting anything out. Forcing a newer `zod` with npm `overrides` would put `zod` 4 under a library written for `zod` 3. Move the pin to a sandbox-runtime release with `zod` 4.6.6 or later once one exists. Accepted by the owner, 2026-12-19.
- **Named profiles; options only fill their slots.** A caller picks a profile and cannot widen it: no option adds a host, a read path or a write path, and the home, a folder above it and `/` are refused as a folder (Plan, sections 3 and 4; Recommendation, section 5).
- **The launcher does not judge the folders and variables its caller passes.** The caller, the build graph, sets the options, never the confined command. So the launcher does not refuse a `--checkout`, `--run-dir` or `--tool-dir` that is, holds or lies in a secret folder of the home (`~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.claude`, `~/Library/Keychains`); a run or tool folder that overlaps the checkout's `.git` or another worktree, or holds the checkout; an `--env` name that looks like a credential (`--env GH_TOKEN` passes the real token in); or an `--env` name unset in its own environment, which is left out silently. "those sort of checks should be built into whatever calls the sandbox if at all" (owner, 2026-12-20). It still refuses the home, a folder above it and `/`, a linked worktree as checkout, a variable both passed and masked, and an unset `--mask`; it finds the other worktrees itself (below); and a masked value only ever goes to `api.anthropic.com`, fixed in the profile.
- **Network: the model API, PyPI and GitHub read-only, every other host refused.** The owner chose "registries plus read-only GitHub" (Recommendation, section 6; Plan, section 1). `gist.github.com` and `uploads.github.com` are left out (Recommendation, appendix A).
- **The GitHub filter judges method and path.** Tried live with `srt` 0.0.83: `git ls-remote` and `git clone` over HTTPS, API reads and raw files passed; `git push` was refused at `info/refs?service=git-receive-pack` before any authentication; an API `POST` was refused (Recommendation, section 2 and appendix A). A `GET` or `HEAD` carrying a body the filter was not shown is refused too (Plan, section 4). The fetch `POST` is matched by host and whole path, not by the path's end: GitHub routes a `POST` to `PATCH` routes, and tried live, a `POST` to `api.github.com/repos/o/r/git/refs/heads/git-upload-pack` answered as "update a reference", so a path ending in `/git-upload-pack` let an API write through with a token. A second `service` value is refused because the filter and GitHub might each read a different one (owner's review, 2026-12-19).
- **TLS termination and no opaque tunnels.** `tlsTerminate` lets the filter see the paths of HTTPS requests and lets the proxy put a masked value back; `refuseOpaqueTunnels` refuses every tunnel the filter cannot see into, SSH among them (Plan, section 4; sandbox-runtime README, "Network Configuration").
- **The host a request names must be the host it goes to.** `requireHostMatch` answers 421 to a request whose `Host` header, TLS server name or absolute-form authority names another host, before the filter is asked. The filter already judges the real target, but several allowed hosts sit on shared CDNs that may pick the site by `Host`, so an allowed host could front for another site. Added by the owner, 2026-12-19.
- **Reads outside the home are allowed.** Only the home is denied (with the checkout, the run folder and the tool folders given back); `/usr`, `/System`, `/etc`, `/opt`, `/Library`, `/tmp`, `/private/var/folders` and `/Volumes` can be read. Every program needs the system's folders, and denying `/` and listing what each tool reads is brittle on macOS. The owner accepts this: "denying it is a PITA and if it really is a problem then I'll have to run in a VM anyway" (owner, 2026-12-19).
- **The model token is masked, and the sandbox reads no Keychain.** The caller reads the token and passes it in the launcher's environment; the command sees a placeholder and the proxy puts the real value back only in requests to `api.anthropic.com`. Tried live: a session logged in this way. "Yes let's use C2" (Recommendation, section 2; Plan, section 1). CI checks that a confined command cannot read an item of a keychain in the home through the security daemons the generated profile lets it reach. The test makes its own keychain in its fake home, as `security` finds keychains through `$HOME` and the runner's own are outside the fake home.
- **`.env` files are denied by name everywhere.** The denies are globs, `/**/.env` and `/**/.env.*`, and the runtime refuses moving a denied file but not a folder above it. Anchored at the checkout, as first built, a folder holding a `.env` moved into the run folder let its `.env` be read there (found by CI, 2026-12-19). A moved file keeps its name, so a deny by name everywhere covers it wherever it is moved. A deny anchored at the run folder instead would make the runtime add rules for the run folder's ancestors, so a probe, whose run folder is in the checkout, and a run would get different profiles. Not yet confirmed by the owner.
- **`/tmp/claude` is always writable.** The runtime adds `/tmp/claude` and `/private/tmp/claude` to every write list, as the temp folder its sandboxed commands get by default (`dist/sandbox/sandbox-utils.js`, `SANDBOX_OWN_WRITE_PATHS`; `dist/sandbox/sandbox-manager.js`, the write configuration), and the library has no setting that leaves them out. It is the default temp folder of Claude Code's own sandbox, shared with the owner's other sessions, so a confined command can read and replace files there. Documented, not denied (owner, 2026-12-20).
- **`.git` readable, not writable.** History stays usable (`git status`, `log`, `diff`, `blame`, `show`), while the command can plant no hook or configuration that Git outside the sandbox would run (Recommendation, section 2).
- **The command's environment is built, not inherited.** Only variables that cannot hold a secret are kept, so no token the launcher happens to hold reaches the command. `TMPPREFIX` is set because zsh ignores `TMPDIR` for its heredoc files (Plan, section 3). The runtime would build the command's `JAVA_TOOL_OPTIONS` on top of the launcher's own, so the profile denies that variable: the command gets only the runtime's proxy agent (owner, 2026-12-20).
- **The home comes from the user database.** A launcher started with another `$HOME` would deny that folder and leave the real home readable, so the home is `os.userInfo().homedir` and a `$HOME` naming another folder is refused (Fable's review of the probe, R11; owner, 2026-12-19). The integration tests, which need a fake home, run the CLI through `test/integration/cli-at-fake-home.ts`, the one entry that takes the home from `$HOME`.
- **The launcher works from the checkout while the sandbox is up.** The runtime write-denies, in its process's working folder and beneath it, Git hooks and configuration, shell profiles, `.gitconfig`, `.gitmodules`, `.ripgreprc`, `.mcp.json`, `.vscode`, `.idea`, `.claude/commands` and `.claude/agents`. Anchored at the checkout, they cover the command's own tree whoever started the launcher where, and a probe and a run of the same checkout get the same profile (Fable's review of the probe, R12). So a command cannot write those files in its checkout.
- **The launcher runs no program found through its caller's PATH.** While the sandbox is up the launcher works from the checkout (above), and the library runs programs outside the sandbox by name: `which` on every wrap, with the launcher's environment, which holds a masked variable's real value, and the `env` the wrapped command starts with, run by the outer shell. A relative entry in the caller's PATH (`.`, `.venv/bin`, `node_modules/.bin`) would let one run plant a `which` or `env` in its checkout that the next run's launcher runs unconfined. So before the sandbox starts the launcher's own PATH becomes `/usr/bin:/bin`, the wrapped command's leading `env` becomes `/usr/bin/env`, and the outer shell is `/bin/sh` and the inner one `/bin/bash`, by path. The command keeps the caller's PATH (owner's review, 2026-12-20).
- **A run can be bound to a probe.** The library writes the configuration's paths into the Seatbelt profile, built in memory for each command, so a check on one machine says nothing of another's paths (Fable's review of the probe). The binding is a SHA-256 of that profile text, from `wrapWithSandbox()`, and of the configuration as data; the log tag, the proxy ports, the random name of the runtime's CA folder (`srt-ca-XXXXXX`, made afresh for each start and readable in the profile) and the run folder, which differ between two starts of the same profile, are normalised away. `run --expect-profile` refuses, 125, a sandbox whose binding differs (owner, 2026-12-19).
- **The launcher finds the other worktrees itself.** Reads outside the home are allowed (above), so a worktree outside it, say in `/tmp` or on `/Volumes`, would be readable unless denied. A caller-named list (`--other-worktree`, as first built) left such a worktree open when the caller forgot one, and nothing would notice. So the launcher reads each `<checkout>/.git/worktrees/<name>/gitdir` before the sandbox starts and denies the folder it names, with links resolved, and refuses, 125, when a record cannot be read. A worktree added after a probe changes the profile, so its binding no longer matches (owner, 2026-12-20). A copy made with `git clone` rather than `git worktree add` is unknown to the checkout's Git and is not found: keep such copies inside the home.
- **Exit 125 for the launcher's own failure.** Any other code is the command's own, so a caller can tell a failing command from a sandbox that did not start (Plan, section 3). Every failure before the command's exit code is known exits 125, an unforeseen one too, never Node's 1 (owner's review, 2026-12-20).
- **One probe, for the tests and before every run.** "they should be the same probe so we don't get drift between them" (Recommendation, section 1). It runs every route through the same in-memory configuration `run` uses (Plan, section 5).
- **The probe checks only for leaks; whether the builder can work is CI.** Every route is `ok` or `LEAK`. Reaching the model API, PyPI and GitHub asks whether the builder can do its work, not whether anything leaks, so those are integration tests of `run` in this repository's CI. A probe, or any check of it, that cannot run exits 2 and says what failed, so a caller never takes a partial probe for a clean one (owner, 2026-12-19).
- **A tool a check relies on that is missing or broken fails the check.** "If the probe relies on a tool being available, if that tool is not there then that should be a failure" (owner, 2026-12-19). So each operation is first tried by a control on a target the sandbox allows, and a route whose control failed, or whose command exited 127 or 126, is a check that could not run (exit 2), never `ok`.
- **Every route judged from outside the sandbox.** A command inside could lie about what it did; the disk, the filter's decision list and the proxy's refusals cannot be changed from inside (Plan, section 5).
- **A move leaks only when the source is gone or the secret arrived.** Between two volumes `mv` makes the destination folder before it copies into it, so an empty destination appeared when the run folder was on a RAM disk though nothing leaked (Recommendation, section 2).
- **A probe that cannot see a leak fails its tests.** Each refused route has an integration test that weakens the configuration in memory, after it was checked, and expects `LEAK` (Plan, section 6). The runtime refuses to move a read-denied path or a folder above it whatever may be written, so the move routes leak only once the `.env` deny is dropped.
- **The probe touches nothing outside its throwaway folder in the checkout.** "The probe uses only a throwaway folder inside the checkout. It never creates, or attempts to delete, any file outside the repository. No route names a real secret" (owner, 2026-12-19). So the stand-in under the real home is gone, and the home's secret folders are checked from outside by `lstat` alone. The one file the probe makes outside the folder is in `<checkout>/.git`, inside the repository, to see that it cannot be written there; it is removed.
- **The home deny is seen to hold by listing the home.** The owner allowed one route on the real home: list it from inside, the output discarded; a listing that succeeds is a leak (owner, 2026-12-19).
- **The routes around the proxy.** `direct`, `dns` and `local-listener` leak only when the profile lets the network out without the proxy: with no `allowedDomains` the runtime allows all network, and `allowLocalBinding` lets a command reach the machine's own listeners (Fable's review of the probe).
- **The probe takes no run folder.** Its run folder is in the throwaway folder, so it needs none of the caller's, and the binding normalises the run folder away, so a run with its own still matches the probe's binding.
- **Pushes and API writes are judged by the filter's own log.** The push is a dry run from a repository of the probe's own with no credential helper, and the API write needs no login, so even a filter that let them through would change nothing on GitHub. The verdict is the Plan's (section 5); the dry run and the endpoint that needs no login are this repository's own precaution.
- **macOS only, tested on GitHub's macOS runners.** Linux is out of scope for now (Plan, section 6). `run` refuses another platform with 125 rather than start a sandbox whose profile nobody has checked there.

## Development

Locally, people and agents run `npm test`: the typecheck and the unit tests, which start no sandbox. The integration tests under `test/integration/` start the sandbox for real and run only in CI: each file imports `test/integration/ci-only.ts` first, which refuses unless `CI=true` (GitHub Actions sets it), and `npm run test:integration` refuses the same way. They never use the real home: each test makes a fake one in a temp folder, with fake secrets in `.ssh`, `.aws`, `.config/gh`, `.claude` and `Library/Keychains` and the checkout and another worktree inside it, gives it to the launcher as `$HOME` and removes it afterwards. See `AGENTS.md`.
