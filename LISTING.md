# GitHub Marketplace listing

Everything the Marketplace listing needs, and the steps to publish a release to it.

## Listing text

**Name** (from `action.yml`, must be unique on the Marketplace): Run FluidGrids Workflow

**Description** (from `action.yml`, at most 125 characters): Start a FluidGrids workflow run from any pipeline, wait for it to finish and use its result in later steps.

**Icon and color** (from `action.yml` `branding`): `play-circle`, `blue`

**Primary category:** Continuous integration
**Secondary category:** Utilities

**About** (the README is shown as the listing page). Short pitch for the release notes or a launch post:

> Run any FluidGrids workflow as a step of your GitHub Actions job. The action starts the run from the workflow's Trigger Manually node with the JSON inputs you pass, waits for it with a growing poll interval, fails the job when the run fails or times out, and gives later steps the run ID, status, a link to the run and its result. It signs in with a FluidGrids app's API key and a workspace delegation kept in repository secrets, and masks every token in the job log.

## Repository

- Public repository `BurdenOff/run-fluidgrids-workflow`, referenced in workflows as `BurdenOff/run-fluidgrids-workflow@v1`.
- Created from a single reviewed commit: the history was scanned with `gitleaks` and read line by line before publication. CI runs `gitleaks` and Trivy on every push.
- License: MIT. The action contains no platform code; it only calls the public FluidGrids API.
- Every workflow runs on GitHub-hosted `ubuntu-latest` runners.

## Before the first Marketplace listing (organization owner, once)

- [ ] Accept the GitHub Marketplace Developer Agreement for the BurdenOff organization.
- [ ] Make sure the publishing account has two-factor authentication enabled (required by the Marketplace).

## Publishing a release

1. Bump `version` in `package.json` in a pull request and merge it.
2. Run the **Release** workflow (Actions tab, on `main`) with that version. It tests, rebuilds, checks `dist/`, tags `vX.Y.Z`, moves the `vX` major tag and creates the GitHub Release.
3. Open the release (**Releases › vX.Y.Z › Edit**), tick **Publish this Action to the GitHub Marketplace**, choose the categories above and save. GitHub checks `action.yml` (name, description, branding) and the README at this point.

Until the Marketplace listing exists, workflows still reference the action directly as `BurdenOff/run-fluidgrids-workflow@v1`: a public repository with a `v1` tag is all GitHub needs to resolve it.

## After publishing

- Link the listing from the FluidGrids docs page _Run FluidGrids workflows from GitHub Actions_ and from the website's integrations page.
- Watch the repository's issues: Marketplace users file them there.
