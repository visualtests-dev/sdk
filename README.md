# visualtests SDK

Capture deterministic screenshots in your tests and upload them to
[visualtests](https://visualtests.dev), which compares each one with your main branch and reports
the differences on the pull request.

| Package                                          | What it is                                             |
| ------------------------------------------------ | ------------------------------------------------------ |
| [`@visualtests/playwright`](packages/playwright) | Screenshots from Playwright tests and Ladle stories    |
| [`@visualtests/cli`](packages/cli)               | The `visualtests` command: uploads screenshots from CI |

Capturing never touches the network, so Playwright's sharding, retries and `--last-failed` work as
usual; uploading is a separate step. In GitHub Actions, give the job `id-token: write` and
`visualtests upload` authenticates with the job's OIDC token on its own; it uploads to
`https://api.visualtests.dev` by default.

## Early access

visualtests is in early access, and we enrol organizations one at a time.
[Request access](https://github.com/visualtests-dev/sdk/issues/new?template=early-access.yml) with
the issue form; the [quick start](https://visualtests.dev/docs/) walks through the rest.

## Install

The packages aren't on npm yet. Install them from this repository with pnpm (npm can't install a
package from a subdirectory of a repository):

```bash
pnpm add -D "@visualtests/playwright@github:visualtests-dev/sdk#path:/packages/playwright"
pnpm add -D "@visualtests/cli@github:visualtests-dev/sdk#path:/packages/cli"
```

Node 22 or later. `@playwright/test` 1.50 or later is a peer dependency of the Playwright SDK.

## About this repository

The SDK is developed in the visualtests monorepo, alongside the service whose API it speaks, and
each change is built and published here. `SOURCE` names the commit it was built from. Issues are
welcome here; pull requests can't be merged into the built output, so describe the change in an
issue instead.

MIT licensed.
