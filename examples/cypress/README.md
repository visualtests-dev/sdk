# Visual review with Cypress

Use Cypress to capture a page or element, then upload the captures for review. This example runs
with `cypress run`. It uses Cypress's normal assertions, screenshot options and retries.

## Try the card example

In a Git repository using Node 22 or later, put [cypress.config.mjs](cypress.config.mjs) at the
root and copy [e2e.js](e2e.js) to `cypress/support/e2e.js`. Copy
[card.cy.js](card.cy.js) to `cypress/e2e/card.cy.js` and
[card.html](../first-review/card.html) to `visual/card.html`.

Install Cypress and the CLI. Use the CLI preview until the npm release offers
`upload --dry-run` and `--require-sidecars`. Commit the example and the lockfile so the
preview can identify the commit.

```bash
npm install --allow-git=root -D cypress@^16.6.0 @visualtests/cypress github:visualtests-dev/sdk#cli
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
- Copy [visual.yml](visual.yml) into `.github/workflows/` after adding the repository to the
  Visualtests GitHub App. The upload job gets GitHub OIDC permission and reads the screenshots
  saved by the Cypress job. Run the complete visual suite on your default branch for baselines.
  Keep the browser and OS consistent across baseline and pull request runs. For an intentionally
  filtered pull request run, upload with `--subset` and the same suite name.
