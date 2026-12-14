# visualtests SDK

Capture deterministic screenshots in your tests and upload them to
[visualtests](https://visualtests.dev), which compares each one with your main branch and reports
the differences on the pull request.

| Package                                          | What it is                                             |
| ------------------------------------------------ | ------------------------------------------------------ |
| [`@visualtests/playwright`](packages/playwright) | Screenshots from Playwright tests and Ladle stories    |
| [`@visualtests/cli`](packages/cli)               | The `visualtests` command: uploads screenshots from CI |

Capturing never touches the network, so Playwright's sharding and retries work as usual. Uploading
the capture output directory is a separate step. Start each full run with empty capture output.
Keep focused reruns, such as `--last-failed`, in separate output to avoid including old screenshots
or reporting omitted screenshots as removed. The service holds large removals for explicit review.
In GitHub Actions, give the job `id-token: write` and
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

## Review your first change

Copy [card.html](examples/first-review/card.html) and [card.spec.mjs](examples/first-review/card.spec.mjs)
into a `visual/` folder in a fresh Git repository. The test opens the card, waits for its heading,
and captures it as `components/plan-card`. To use your own component, point the test at its page
and assert that the content you want to compare is ready.

Install the packages and their matching Chromium once. The package lock keeps CI on the same
versions. This walkthrough expects `testInfo` to put captures in `test-results` and the CLI to
offer `upload --dry-run`. If your npm versions lack either feature, install both
[current builds from this repository](#install) before using the sample workflow.

```bash
npm init -y
npm install -D @playwright/test @visualtests/playwright @visualtests/cli
npx playwright install chromium
```

Commit the card, test, package manifest and lockfile on `main` so the upload plan can name its commit.
Capture the card locally, then inspect the upload plan. These two commands work offline after
installation and need no token. The JSON should list just `components/plan-card` under `screenshots`.

```bash
npx playwright test visual/card.spec.mjs --grep 'shows the team plan$'
npx visualtests upload test-results --suite cards --dry-run --json
```

1. Enrol the repository through the visualtests GitHub App and copy [visual.yml](examples/first-review/visual.yml)
   to `.github/workflows/visual.yml`. Push the card and workflow on `main`. The workflow uses the job's OIDC identity, reads the last 200 ancestors and uploads the
   full suite. Wait for the first build to show **1 added** and **accepted**. This is the baseline.
2. Open a pull request on the same repository with a README-only edit. The check should report
   **0 changed, 1 unchanged**. If everything is added again, check the upload's reference message,
   the suite name (`cards`) and the checkout history before continuing.
3. In that pull request, change only the heading's `font-weight: 500` to `font-weight: 600` in
   `visual/card.html`. The workflow should report **1 changed**. Open its review link and select
   **components/plan-card** to see the title change. To reproduce locally, rerun the same Playwright
   command above. Keep baseline and comparison runs on the same browser and OS.

A downstream GitHub Actions job with `needs: card` can read
`needs.card.outputs.screenshots` (a JSON array containing `"components/plan-card"`),
`needs.card.outputs.changed` (`"1"` for the title edit) and `needs.card.outputs.review_url` (the
URL to open). If GitHub cannot supply a job identity, the local capture and upload plan still work.

## About this repository

The SDK is developed in the visualtests monorepo, alongside the service whose API it speaks, and
each change is built and published here: the `main` branch holds every package, and the `cli` and
`playwright` branches each hold one, ready to install. `SOURCE` names the commit it was built from.
A build between releases has a prerelease version (`0.1.1-dev.g<commit>`); a release's build has
the plain version, and the Publish workflow publishes it to npm once a maintainer approves.
Issues are welcome here; pull requests can't be merged into the built output, so describe the change in an
issue instead.

MIT licensed.
