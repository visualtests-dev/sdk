# visualtests SDK

Capture deterministic screenshots in your tests and upload them to
[visualtests](https://visualtests.dev), which compares each one with your main branch and reports
the differences on the pull request.

| Package                                          | What it is                                             |
| ------------------------------------------------ | ------------------------------------------------------ |
| [`@visualtests/playwright`](packages/playwright) | Screenshots from Playwright tests and Ladle stories    |
| [`@visualtests/cli`](packages/cli)               | The `visualtests` command: uploads screenshots from CI |

Capturing never touches the network, so Playwright's sharding and retries work as usual; uploading
`test-results` is a separate step. Upload the whole suite: after a run of only some tests
(`--last-failed`, say) `test-results` holds only their screenshots, and the build reports the rest as
removed. The service holds large removals for explicit review. In GitHub Actions, give the job `id-token: write` and
`visualtests upload` authenticates with the job's OIDC token on its own; it uploads to
`https://api.visualtests.dev` by default.

## Early access

visualtests is in early access, and we enrol organizations one at a time.
[Request access](https://github.com/visualtests-dev/sdk/issues/new?template=early-access.yml) with
the issue form; the [quick start](https://visualtests.dev/docs/) walks through the rest.

## Install

```bash
npm install -D @visualtests/playwright @visualtests/cli
# or
pnpm add -D @visualtests/playwright @visualtests/cli
```

Node 22 or later. `@playwright/test` 1.50 or later is a peer dependency of the Playwright SDK.
Every release has a [provenance attestation](https://docs.npmjs.com/generating-provenance-statements)
from this repository's Publish workflow; [CHANGELOG.md](CHANGELOG.md) lists what changed.

To try a change before it's released, install a package from its branch of this repository, which
holds the latest build:

```bash
npm install -D github:visualtests-dev/sdk#playwright github:visualtests-dev/sdk#cli
```

## About this repository

The SDK is developed in the visualtests monorepo, alongside the service whose API it speaks, and
each change is built and published here: the `main` branch holds every package, and the `cli` and
`playwright` branches each hold one, ready to install. `SOURCE` names the commit it was built from.
A build between releases has a prerelease version (`0.1.1-dev.g<commit>`); a release's build has
the plain version, and the Publish workflow stages it on npm for a maintainer to approve. Issues are
welcome here; pull requests can't be merged into the built output, so describe the change in an
issue instead.

MIT licensed.
