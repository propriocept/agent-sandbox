# agent-sandbox

A TypeScript CLI run directly by Node 26, with no build step. Read `README.md` for what it does and why.

## Verify your work

- `npm ci` once, then after every change `npm test`: `tsc --noEmit` (strict), then the unit tests under `test/*.test.ts` with `node --test`. Unit tests start no process.
- `npm run test:integration` runs `test/integration/*.test.ts`, which start the sandbox for real. It must pass before you open a PR. It runs on macOS only.
- A run has succeeded when it exits 0: `npm test; echo "exit=$?"`.
- One test file: `node --test test/filter.test.ts`.

## Rules for the code

- Erasable TypeScript only, so Node can strip the types: no `enum`, no parameter properties, no `namespace`. Imports name the `.ts` file.
- Never write a settings file: the sandbox's configuration is built in memory from a profile.
- An option fills a slot a profile has; never add an option that adds a host, a read path or a write path.
- `@anthropic-ai/sandbox-runtime` is pinned exactly. Change the pin only in its own PR, and read the library's README for every option you rely on.
- `main` is protected: work on a branch and open a PR.
