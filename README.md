# Run FluidGrids Workflow

A GitHub Action that starts a [FluidGrids](https://fluidgrids.ai) workflow run from any GitHub Actions job, waits for it to finish, and hands its result to the next steps. Use it to run a release checklist, notify a team, sync data or call an AI agent as part of CI, and to fail the job when the workflow fails.

```yaml
- name: Run the release checklist
  id: checklist
  uses: BurdenOff/run-fluidgrids-workflow@v1
  with:
    api-key: ${{ secrets.FLUIDGRIDS_API_KEY }}
    api-secret: ${{ secrets.FLUIDGRIDS_API_SECRET }}
    delegation-id: ${{ vars.FLUIDGRIDS_DELEGATION_ID }}
    workflow-key: release-checklist
    inputs: '{"version": ${{ toJSON(github.ref_name) }}, "commit": ${{ toJSON(github.sha) }}}'

- name: Use the result
  env:
    RESULT: ${{ steps.checklist.outputs.result }}
  run: echo "Approved by $(echo "$RESULT" | jq -r .approvedBy)"
```

## What it does

1. Signs in to FluidGrids with an app's API key and the delegation you granted the app.
2. Picks the workflow version (the one you name, else the active version, else the newest) and its **Trigger Manually** node.
3. Starts a run, passing `inputs` to the trigger node.
4. With `wait: true` (the default), checks the run's status with a growing interval (2 seconds, up to 15 seconds) until it ends or `timeout` passes.
5. Sets the step outputs and writes a job summary with a link to the run in the FluidGrids app.

The step fails when the run ends `FAILED`, `CANCELLED` or `TERMINATED`, when it does not finish before `timeout`, or when the run cannot be started.

## Set up

### 1. A workflow with a Trigger Manually node

The action starts a run the same way the **Run** button does: from the workflow's **Trigger Manually** node. Whatever you pass in `inputs` arrives as that node's output, so the next node can read it (for example `${trigger.payload.version}`).

If a version has more than one Trigger Manually node, name the one to use with `trigger-node-id`.

### 2. An app, an API key and a delegation

In FluidGrids, open **Developer** (**Workspace & account › Account & platform › More › Developer**):

1. **Make a sign-in app** for your CI (**New sign-in app**, kind **Automation**), for example _GitHub Actions_. Under **What it can do**, add `workspace:read` and `workspace:write`.
2. **Make an API key** for that app (**API keys › New key**). Copy the key and its secret: the secret is shown once.
3. On the app's page, open **More › Delegations** and **Grant Delegation**. Choose the scopes, the workspace the workflows live in, and an expiry date. The delegation lets the app act as you in that workspace, so runs started by the action are checked against your role and show you as the user who started them.
4. Copy the delegation's ID. The Developer page shows only its first eight characters; the FluidGrids CLI lists the full ID:

   ```bash
   npx @fluidgrids/cli auth login
   npx @fluidgrids/cli auth delegations list
   ```

A delegation must name specific workspaces and have an expiry date. When it expires, grant a new one and update `FLUIDGRIDS_DELEGATION_ID`.

### 3. Repository secrets and variables

In the GitHub repository, open **Settings › Secrets and variables › Actions** and add:

| Name                       | Kind     | Value                                                   |
| -------------------------- | -------- | ------------------------------------------------------- |
| `FLUIDGRIDS_API_KEY`       | Secret   | The API key                                             |
| `FLUIDGRIDS_API_SECRET`    | Secret   | The API key's secret                                    |
| `FLUIDGRIDS_DELEGATION_ID` | Variable | The delegation ID                                       |
| `FLUIDGRIDS_WORKSPACE_ID`  | Variable | Only when the delegation covers more than one workspace |

Never write the key or the secret into a workflow file.

## Inputs

| Input              | Required | Default                                                      | Description                                                                                                                                                                                  |
| ------------------ | -------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workflow-key`     | Yes      |                                                              | Key of the workflow to run.                                                                                                                                                                  |
| `api-key`          | Yes¹     |                                                              | API key of a FluidGrids app.                                                                                                                                                                 |
| `api-secret`       | Yes¹     |                                                              | Secret of the API key.                                                                                                                                                                       |
| `delegation-id`    | Yes¹     |                                                              | Delegation that lets the app act for you in the workspace.                                                                                                                                   |
| `access-token`     | No       |                                                              | A platform access token to use instead of the API key, secret and delegation. Access tokens are short-lived, so prefer an API key in CI. Needs `workspace-id`.                               |
| `workspace-id`     | No       | the delegation's workspace                                   | Workspace to run in. Required when the delegation covers several workspaces, and with `access-token`.                                                                                        |
| `version`          | No       | active, else newest                                          | Workflow version to run.                                                                                                                                                                     |
| `trigger-node-id`  | No       | the Trigger Manually node                                    | Trigger node to start from.                                                                                                                                                                  |
| `inputs`           | No       | `{}`                                                         | JSON object passed to the trigger node. Insert values from GitHub contexts with `toJSON(...)`, for example `{"commit": ${{ toJSON(github.sha) }}}`, so quotes in them cannot break the JSON. |
| `wait`             | No       | `true`                                                       | Wait for the run to finish. With `false` the step succeeds as soon as the run has started.                                                                                                   |
| `timeout`          | No       | `10m`                                                        | How long to wait: seconds (`600`) or a duration (`90s`, `10m`, `1h`), at most `6h`.                                                                                                          |
| `idempotency-key`  | No       | a new random key                                             | Starting again with the same key returns the first run instead of starting another one. Use it to make a re-run of the job reuse its run, for example `deploy-${{ github.sha }}`.            |
| `result-max-bytes` | No       | `32768`                                                      | Largest `result` output, 256 bytes to 512 KiB.                                                                                                                                               |
| `summary-result`   | No       | `false`                                                      | Show the run's result in the job summary.                                                                                                                                                    |
| `api-url`          | No       | `https://graphqlworkspaces.burdenoff.com/workspaces/graphql` | FluidGrids workspace API.                                                                                                                                                                    |
| `global-api-url`   | No       | `https://graphql.burdenoff.com/global/graphql`               | FluidGrids sign-in API.                                                                                                                                                                      |
| `app-url`          | No       | `https://app.fluidgrids.ai`                                  | FluidGrids app, used for links to the run.                                                                                                                                                   |

¹ Unless `access-token` is set.

## Outputs

| Output    | Description                                                                                                                                                                                     |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run-id`  | ID of the run.                                                                                                                                                                                  |
| `run-url` | Link to the run in the FluidGrids app.                                                                                                                                                          |
| `version` | Workflow version that ran.                                                                                                                                                                      |
| `status`  | `COMPLETED`, `FAILED`, `CANCELLED` or `TERMINATED` when the run ended; `STARTED` with `wait: false`; `TIMED_OUT`; or `ERROR` when the run could not be started or read.                         |
| `result`  | JSON output of the node that finished last (the run's result). A result larger than `result-max-bytes` is replaced by `{"truncated": true, "bytes": <size>, "preview": "<start of the JSON>"}`. |
| `error`   | Error message when the run failed or could not be started.                                                                                                                                      |

## Examples

### Start a run without waiting

```yaml
- uses: BurdenOff/run-fluidgrids-workflow@v1
  with:
    api-key: ${{ secrets.FLUIDGRIDS_API_KEY }}
    api-secret: ${{ secrets.FLUIDGRIDS_API_SECRET }}
    delegation-id: ${{ vars.FLUIDGRIDS_DELEGATION_ID }}
    workflow-key: notify-release
    wait: false
```

### Run a pinned version and keep going when it fails

```yaml
- id: smoke
  continue-on-error: true
  uses: BurdenOff/run-fluidgrids-workflow@v1
  with:
    api-key: ${{ secrets.FLUIDGRIDS_API_KEY }}
    api-secret: ${{ secrets.FLUIDGRIDS_API_SECRET }}
    delegation-id: ${{ vars.FLUIDGRIDS_DELEGATION_ID }}
    workflow-key: production-smoke-test
    version: v4
    timeout: 20m

- if: steps.smoke.outputs.status != 'COMPLETED'
  env:
    STATUS: ${{ steps.smoke.outputs.status }}
    RUN_URL: ${{ steps.smoke.outputs.run-url }}
  run: echo "::warning::Smoke test ended $STATUS: $RUN_URL"
```

### Read fields of the result

```yaml
- if: fromJSON(steps.checklist.outputs.result).approved
  run: echo "Checklist approved"
```

Complete workflow files to copy are in [`examples/`](examples): [run after a deployment and wait](examples/run-after-deploy.yml), and [start on a release without waiting](examples/start-on-release.yml).

## Security

- The API key, its secret and every token the action receives are masked in the job log with `core.setSecret`. The action never prints them.
- Runs act as the user who granted the delegation, with that user's permissions in the workspace. Revoke the delegation or the API key under **Developer** to cut access at once.
- The job summary leaves out the run's result unless you set `summary-result: true`, because anyone who can read the repository's Actions runs can read the summary.
- The action talks only to the three URLs in its inputs, over HTTPS.
- Pin the action to a release tag (`@v1`) or, for the strictest supply-chain policy, to the release's commit SHA.

## Troubleshooting

| Error                                       | Fix                                                                                                                                           |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `The API key was not accepted`              | The key or secret is wrong, revoked or expired. Create a new key.                                                                             |
| `The delegation was not found for this app` | The delegation belongs to another app, was revoked or expired, or has no expiry or no specific workspaces. Grant a new one on the app's page. |
| `The delegation covers N workspaces`        | Set `workspace-id`.                                                                                                                           |
| `No workflow with key ...`                  | Check `workflow-key`, and that the workflow is in the delegation's workspace.                                                                 |
| `... has no Trigger Manually node`          | Add a Trigger Manually node to the workflow, or set `trigger-node-id`.                                                                        |
| `QUOTA_EXHAUSTED`                           | The workspace has used its monthly runs. See _Plans and quotas_ in the FluidGrids docs.                                                       |
| `did not finish within the timeout`         | The run keeps going in FluidGrids. Raise `timeout`, or use `wait: false`.                                                                     |

## Documentation

[Run FluidGrids workflows from GitHub Actions](https://docs.fluidgrids.ai/users/github-actions) in the FluidGrids docs.

## Support

- Questions and bug reports: [open an issue](https://github.com/BurdenOff/run-fluidgrids-workflow/issues) or email support@fluidgrids.com.
- Security problems: see [SECURITY.md](SECURITY.md); do not open a public issue.

## Development

```bash
bun install --frozen-lockfile
bun run sanity   # format check, type check, tests with coverage, build, and a dist/ diff check
```

`dist/` is the bundled action that the runner executes, so it is committed. After changing `src/` or the dependencies, run `bun run build` and commit `dist/`; CI fails when `dist/` does not match the sources.

Releases are cut with the **Release** workflow (Actions tab): it tests, rebuilds, checks `dist/`, tags `vX.Y.Z` and moves the `vX` major tag.

## License

[MIT](LICENSE)
