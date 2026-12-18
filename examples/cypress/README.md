# Visual review with Cypress

Use Cypress to capture a page or element, then upload the captures for review. This example runs
with `cypress run`. It uses Cypress's normal assertions, screenshot options and retries.

## Try the card example

In a Git repository using Node 22 or later, put [cypress.config.mjs](cypress.config.mjs) at the
root and copy [e2e.js](e2e.js) to `cypress/support/e2e.js`. Copy
[card.cy.js](card.cy.js) to `cypress/e2e/card.cy.js` and
[card.html](../first-review/card.html) to `visual/card.html`.

Install Cypress and the GitHub previews of the adapter and CLI. Commit the example and the lockfile
so the upload preview can identify the commit.

```bash
npm install --allow-git=root -D cypress@^16.6.0 github:visualtests-dev/sdk#cypress github:visualtests-dev/sdk#cli
```

Run the example with Chrome installed and preview which screenshots would upload. The preview
works locally without a token and lists `components/plan-card` under `screenshots`.

```bash
npx cypress install
npx cypress run --browser chrome
npx visualtests upload cypress/screenshots/visualtests-captures --suite cypress --require-sidecars --dry-run --json
```

## Use it in your project

- Follow the [Cypress SDK setup](../../packages/cypress) to register the task and command in an
  existing project.
- Call `cy.visualScreenshot("pages/pricing", { capture: "viewport" })` for a page or
  `cy.get("article").visualScreenshot("components/plan-card")` for an element. Assert that the
  content you want to review is visible before capture.
- The helper marks screenshots from the last passing attempt after a successful Cypress run.
  `--require-sidecars` limits the upload to those marked captures. Cypress keeps ordinary
  `cy.screenshot()` images, earlier attempts and automatic failure screenshots for debugging.

## Run on GitHub Actions

Add the repository to the Visualtests GitHub App and copy [visual.yml](visual.yml) into
`.github/workflows/`. Keep your existing Cypress test command or use the
[official Cypress Action](https://docs.cypress.io/app/continuous-integration/github-actions).
For the Action, keep both install steps and use this step in place of `cypress run`.

```yaml
- uses: cypress-io/github-action@v7
  with:
    install: false
    browser: chrome
```

The `capture` job saves `visualtests-captures` after Cypress succeeds. The `upload` job downloads
that artifact by ID and runs the standard Visualtests upload Action with `require-sidecars: true`.
Grant `id-token: write` only to `upload` so Cypress tests and dependency installation run without
access to the upload identity. The example keeps artifacts for one day.
[GitHub repository readers can download artifacts](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts).

Run the full suite on your default branch to establish the baseline. Keep the browser and OS
consistent across runs. For a filtered pull request run, set `subset: true` on the upload step
and use the same suite name.
