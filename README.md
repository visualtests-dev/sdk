# @visualtests/cypress

Capture screenshots from Cypress end-to-end and component tests and upload them for visual review. Requires
Cypress 16.6 or later in the 16.x series and Node 22 or later.

Install the GitHub previews of the adapter and CLI.

```sh
npm install --allow-git=root -D github:visualtests-dev/sdk#cypress github:visualtests-dev/sdk#cli
```

Register the task in Cypress's Node config, then call the command registration function from
your support file.

```js
// cypress.config.mjs
import { defineConfig } from "cypress";
import { registerVisualtests } from "@visualtests/cypress";

export default defineConfig({
	e2e: {
		setupNodeEvents(on, config) {
			on("after:run", registerVisualtests(on, config));
		},
	},
});
```

```js
// cypress/support/e2e.js
import { registerVisualtestsCommands } from "@visualtests/cypress/support";

registerVisualtestsCommands();
```

If your config already handles `after:run`, use one handler and await both callbacks inside it.
Keep Cypress's `trashAssetsBeforeRuns` enabled so each run starts with fresh screenshots.

```js
setupNodeEvents(on, config) {
	const publishVisualtests = registerVisualtests(on, config);
	on("after:run", async (results) => {
		await publishVisualtests(results);
		await writeReport(results); // Your existing report handler.
	});
}
```

For component tests, use the same registration in `component.setupNodeEvents` and the Cypress
component support file (for example, `cypress/support/component.js`). Select component testing
with `--component`. If CI runs both types, use separate Visualtests suite names. Give each run its
own screenshots folder, or finish its upload before the next Cypress run clears the folder.

## Capture and preview

```js
it("shows the team plan", () => {
	cy.visit("/pricing");
	cy.contains("h2", "Team plan").should("be.visible");
	cy.visualScreenshot("pages/pricing", { capture: "viewport" });
	cy.get('[data-cy="team-plan"]').visualScreenshot("components/team-plan");
});
```

`visualScreenshot(name, options?)` uses Cypress's screenshot options. Give each capture its own
stable name, ignoring case, and each test its own title path within the spec. The adapter owns
native filenames and always uses a fresh file for each capture. The name you supply appears in
Visualtests. Use Cypress assertions for readiness and select the browser and viewport in your
tests or CI config.
To capture a state at several widths, call `cy.viewport()` before each capture and give each width
its own screenshot name.
Cypress stores all PNGs in its configured `screenshotsFolder`. After a successful `cypress run`,
the plugin publishes the complete set of named captures from passing attempts in
`visualtests-captures` under that folder. A successful run with zero eligible captures leaves
an empty directory so a sharded upload can report an empty shard. In interactive mode, captures
are available as Cypress PNGs.
Use a separate screenshots folder for each concurrent job, or finish uploading a run before
starting another in the same folder. The SDK publishes the finished set with a rename inside the
screenshots folder. If an upload reports an interrupted Cypress capture, rerun Cypress to clear
temporary files and publish a complete set.

Preview and upload with the Visualtests CLI. Run the preview from a Git checkout to list screenshot
names and dimensions without a token. Point the upload directly at `visualtests-captures` under
your configured screenshots folder. Keep uploads of ordinary PNGs rooted in a separate folder.

```sh
npx cypress install
npx cypress run --browser chrome
npx visualtests upload cypress/screenshots/visualtests-captures --suite cypress --require-sidecars --dry-run --json
```

Drop `--dry-run` to upload. Run the full visual suite on the default branch to establish the
baseline. Use `--subset` with the same suite name for an intentionally filtered pull request run.

## GitHub Actions

Run your tests with `cypress run` or the
[official Cypress Action](https://docs.cypress.io/app/continuous-integration/github-actions).
After a successful run, use the standard Visualtests upload Action with the `visualtests-captures`
directory and `require-sidecars: true`. The [Cypress workflow example](https://github.com/visualtests-dev/sdk/tree/main/examples/cypress#run-on-github-actions)
captures and uploads in the same job, using `id-token: write` for GitHub OIDC.
The permission applies to the whole job. Run it on trusted events with dependencies you trust.

## Troubleshoot

- If `cy.visualScreenshot` is missing, check that Cypress loads the support file that calls
  `registerVisualtestsCommands()`.
- If Cypress reports an unhandled `visualtests:record` task, check that `setupNodeEvents` calls
  `registerVisualtests(on, config)`.
- If `visualtests-captures` is missing, check that `cypress run` finished successfully and that
  your `after:run` handler awaited the publisher. Check the final `screenshotsFolder` for the
  directory. If the directory is empty, check that a passing attempt called `cy.visualScreenshot()`.
  Ordinary `cy.screenshot()` images stay in Cypress's output for debugging.
