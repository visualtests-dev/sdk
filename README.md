# visualtests SDK

Capture deterministic screenshots in your tests and upload them to
[visualtests](https://visualtests.dev), which compares each one with your main branch and reports
the differences on the pull request.

| Package                                          | What it is                                                |
| ------------------------------------------------ | --------------------------------------------------------- |
| [`@visualtests/playwright`](packages/playwright) | Screenshots from Playwright tests                         |
| [`@visualtests/cypress`](packages/cypress)       | Screenshots from Cypress tests                            |
| [`@visualtests/capture`](packages/capture)       | The `visualtests-capture` command for Ladle and Storybook |
| [`@visualtests/cli`](packages/cli)               | Upload screenshots and review pull requests from the CLI  |

Capture writes screenshots locally. Uploading the capture output is a separate step, and Playwright's
sharding and retries work as usual. Playwright clears output for the projects it
runs. For `--last-failed`, keep the previous run's `.last-run.json` so Playwright can select the
failed tests first. If projects use separate output directories, upload only the selected projects'
output to keep stale captures out. Use `visualtests upload --subset` with the regular suite name to
review a focused run. Check `visualtests upload --help` for `--subset`. If your npm version lacks
the flag, [install the CLI preview](#install) from `github:visualtests-dev/sdk#cli`. The subset has
its own review and compares only the submitted screenshots.
Keep full uploads on your default branch for baselines.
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
See the capture quickstarts for [Ladle](packages/capture/README.md#ladle) and
[Storybook](packages/capture/README.md#storybook).
Copy the [Ladle workflow](https://github.com/visualtests-dev/action/blob/main/examples/ladle.yml) or
[Storybook workflow](https://github.com/visualtests-dev/action/blob/main/examples/storybook.yml)
to capture and upload your stories in GitHub Actions.
For Cypress, follow the [visual review example](examples/cypress).
Use Playwright to capture a [static deployment](https://visualtests.dev/docs/#static-deployments).
See the [cross-browser guide](https://visualtests.dev/docs/cross-browser/) for GitHub Actions
examples covering Chrome, Edge, Firefox, and native Safari.
[Upload PNGs from Vitest Browser Mode](https://visualtests.dev/docs/#vitest) with the CLI.
Every release has a [provenance attestation](https://docs.npmjs.com/generating-provenance-statements)
from this repository's Publish workflow; [CHANGELOG.md](CHANGELOG.md) lists what changed.

To try a change before it's released, install a package from its branch of this repository, which
holds the latest build:

```bash
npm install -D github:visualtests-dev/sdk#playwright github:visualtests-dev/sdk#cli
```

For Ladle and Storybook, use `github:visualtests-dev/sdk#capture` as the install specifier for `@visualtests/capture`.
If you're moving capture to that package and use local replay with `visualtests diagnose`, install
`@visualtests/cli` from `github:visualtests-dev/sdk#cli` too.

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
npx visualtests upload test-results --suite cards --require-sidecars --dry-run --json
```

1. Add the repository to the GitHub App installation. Link that installation to your organization
   in Visualtests if needed, and confirm the repository appears there.
2. Copy [the Playwright workflow](examples/first-review/visual.yml) to `.github/workflows/visual.yml`
   and land it on your default branch. Change `main` in the example if your default branch has a
   different name. Wait for **1 added** and **accepted**. This is the baseline. A PR upload before
   this run can report every screenshot as added.
3. Open a pull request on the same repository with a README-only edit. The check should report
   **0 changed, 1 unchanged**. If everything is added again, check the upload's reference message,
   the suite name (`cards`) and the checkout history before continuing.
4. In that pull request, change only the heading's `font-weight: 500` to `font-weight: 600` in
   `visual/card.html`. The workflow should report **1 changed**. Open its review link and select
   **components/plan-card** to see the title change. To reproduce locally, rerun the same Playwright
   command above. Keep baseline and comparison runs on the same browser and OS.

A downstream GitHub Actions job with `needs: card` can read
`needs.card.outputs.changed` (`"1"` for the title edit) and `needs.card.outputs.review_url` (the
URL to open). To list captured screenshot names locally, run the CLI preview above.
If a downstream job in your current workflow reads `needs.card.outputs.screenshots`, keep the
existing capture plan step and its `screenshots` output mapping when updating your copy.

## Test CLI reviews locally

From the `main` branch of this repository, install the CLI dependencies once with Node.js 22
or newer. Then run the test offline.

```sh
npm --prefix packages/cli install --no-package-lock --ignore-scripts
node test/cli-review.test.mjs
```

The [review emulator](test/review-emulator.mjs) serves one read-only fixture, `acme/site`
PR #42, on a random loopback port. It needs no account. The test downloads a PNG, opens
it, refreshes the review and verifies that an edited file is detected. It uses a temporary
folder with spaces, Unicode and a path longer than 260 characters.

For your own tests, call `await startReviewEmulator()` and pass the returned `env` to the
CLI subprocess. Call `close()` in a `finally` block. The emulator does not accept uploads,
issue OAuth grants or save decisions.

## About this repository

The SDK is developed in the visualtests monorepo, alongside the service whose API it speaks.
The `main` branch holds every package, and the `cli`, `playwright`, `cypress` and `capture`
branches each hold one, ready to install. `SOURCE` names the commit the SDK was built from.
A build between releases has a prerelease version (`0.1.1-dev.g<commit>`); a release's build has
the plain version, and the Publish workflow publishes it to npm once a maintainer approves.
Issues are welcome here; pull requests can't be merged into the built output, so describe the change in an
issue instead.

MIT licensed.
