// The integration tests start the sandbox for real, so they run only in CI: GitHub Actions sets
// CI=true. Every file under test/integration/ imports this module first, and `npm run
// test:integration` runs it before the tests, so neither starts a sandbox anywhere else. Locally,
// people and agents run `npm test`.

export const REFUSAL =
  "the integration tests start the sandbox and run only in CI (CI=true, which GitHub Actions sets); run `npm test` locally";

if (process.env["CI"] !== "true") {
  if (import.meta.main) {
    console.error(`agent-sandbox: ${REFUSAL}`);
    process.exit(1);
  }
  throw new Error(REFUSAL);
}
