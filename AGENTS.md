# run-fluidgrids-workflow

A JavaScript GitHub Action (Node 24 runtime) that starts a FluidGrids workflow run and optionally waits for it. Published as `BurdenOff/run-fluidgrids-workflow` on the GitHub Marketplace. This is a public repository: keep everything in it fit for public reading (no internal hostnames, paths, account names or credentials).

## Layout

- `action.yml`: inputs, outputs, branding. The runner executes `dist/index.js`.
- `src/inputs.ts`: input parsing and validation (fails before any network call).
- `src/client.ts`: GraphQL client. Sign-in is API key → `authenticateAPIKey` → `exchangeOwnDelegation` → `issueWorkspaceToken`; FluidGrids calls send both tokens, `x-workspace-id`, `x-product-slug: fluidgrids` and the app Origin. Every token goes through `onSecret` (masked).
- `src/run.ts`: version and trigger-node resolution, `triggerWorkflow`, polling with backoff, result extraction and trimming.
- `src/summary.ts`: the job summary.
- `src/main.ts`: wiring, outputs and failure handling. `src/index.ts` is the bundle entry.
- `tests/`: `bun test` with a scripted fake gateway (`tests/fake-api.ts`); no network.

## Commands

```bash
bun install --frozen-lockfile
bun run sanity   # format:check, type:check, tests (coverage gate in bunfig.toml), build, dist/ diff
```

## Rules

- `dist/` is generated: change `src/`, run `bun run build`, commit both. CI fails when they differ.
- Pin every third-party `uses:` to a full commit SHA with the release as a comment; `.github/scripts/check-workflow-policy.sh` enforces it.
- Every workflow runs on GitHub-hosted `ubuntu-latest` runners (public repository).
- Never log a credential or token, and never put request variables into an error message.
- Running `node dist/index.js` outside GitHub Actions prints `::add-mask::<secret>` lines to stdout (the runner normally consumes them). Filter them out when testing locally with real credentials.
- Releases: run the **Release** workflow with the version in `package.json`; it tags `vX.Y.Z` and moves `vX`. See LISTING.md for the Marketplace step.
