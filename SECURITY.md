# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem. Email **security@fluidgrids.com** with:

- what you found and how to reproduce it,
- the version or commit of the action you used,
- whether credentials or run data could be exposed.

We reply to every report and tell you when a fix is released.

## Supported versions

Only the latest release of the current major version (`v1`) receives fixes. Pin `@v1` to get them automatically, or pin a release commit SHA and update it when a fix is released.

## How the action handles secrets

- The API key, its secret and every token the action receives are masked in the job log.
- The action talks only to the three URLs in its inputs, over HTTPS, and never follows a redirect.
- The run's result is left out of the job summary unless `summary-result: true` is set.
