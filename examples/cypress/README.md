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
`.github/workflows/`. Change `main` in the triggers if your default branch has a different name.
The example uses `cypress run`. If your workflow uses the
[official Cypress Action](https://docs.cypress.io/app/continuous-integration/github-actions),
keep the earlier dependency and browser installs and use this step to run the tests.

```yaml
- uses: cypress-io/github-action@v7
  with:
    install: false
    browser: chrome
```

After Cypress succeeds, the Visualtests Action reads `cypress/screenshots/visualtests-captures`
from the same job’s workspace. The job uses `id-token: write` for GitHub OIDC and runs on
default-branch pushes and same-repository pull requests from contributors other than Dependabot.
Every step in the job can request that identity, including dependency installation and Cypress.
Use the example for changes and dependencies you trust to run with the repository’s upload permission.

Run the full suite on your default branch and wait for an accepted baseline. Then open a pull
request from a branch in the same repository and follow the review link in the GitHub check.
Keep the browser and OS consistent across runs. For a filtered pull request run, set
`subset: true` on the upload step and use the same suite name.
