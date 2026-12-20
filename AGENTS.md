# agent-sandbox

A TypeScript CLI run directly by Node 26, with no build step. Read `README.md` for what it does and why.

## Verify your work

- `npm ci` once, then after every change `npm test`: `tsc --noEmit` (strict), then the unit tests under `test/*.test.ts` with `node --test`. Unit tests start no process.
- Never run the integration tests (`npm run test:integration`, `node --test test/integration/...`) or anything else that starts a sandbox on your machine: they run only in CI. `test/integration/*.test.ts` start the sandbox for real; each file under `test/integration/` imports `./ci-only.ts` first, which throws unless `CI=true` (GitHub Actions sets it), and `npm run test:integration` refuses the same way. Push and read CI's results; CI must pass before a PR merges.
- An integration test never uses `os.homedir()` or the real home: it takes a layout from `test/integration/helpers.ts`, with a fake home holding fake secrets and the checkout inside it, and passes that home to the launcher as `$HOME`.
- A run has succeeded when it exits 0: `npm test; echo "exit=$?"`.
- One test file: `node --test test/filter.test.ts`.

## Rules for the code

- Erasable TypeScript only, so Node can strip the types: no `enum`, no parameter properties, no `namespace`. Imports name the `.ts` file.
- Never write a settings file: the sandbox's configuration is built in memory from a profile.
- An option fills a slot a profile has; never add an option that adds a host, a read path or a write path.
- `@anthropic-ai/sandbox-runtime` is pinned exactly. Change the pin only in its own PR, and read the library's README for every option you rely on.
- `main` is protected: work on a branch and open a PR.
