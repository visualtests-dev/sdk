import { expect, test as test$1 } from "@playwright/test";
import { _ as mergeSidecar, a as selected, c as watchStoryPage, d as screenshot, f as FROZEN_TIME, g as OWNERS_FILE, h as stabilize, i as listStories, l as serveStatic, m as geometry, n as StoryOptionsSchema, o as storyViewports, p as freeze, r as captureLadle, s as waitForStory, t as DEFAULT_VIEWPORTS, u as captureMeta, v as readSidecar, y as toIgnoreRects } from "./ladle-D4IiqwUr.mjs";
// src/fixture.ts
/**
* The fixture's setup: freeze the page (unless `visualtestsFreeze` is false; the fixtures freeze it
* earlier, when the page is made), then hand the test a `screenshot` bound to it. Each
* screenshot's entry is merged into the sidecar under a lock as it is taken, so parallel workers,
* retries and crashed runs all leave a consistent `visualtests.json`.
*/
async function setupVisualtests(page, options) {
	if (options.visualtestsFreeze !== false) await freeze(page, options.visualtestsFreeze);
	return { screenshot: (name, screenshotOptions) => screenshot(page, options.project ? `${options.project}/${name}` : name, {
		...screenshotOptions,
		outDir: options.visualtestsDir,
		owner: options.owner
	}) };
}
/**
* The test taking screenshots, for `screenshot`'s collision check. Playwright's workers are child
* processes of the run's runner process, so its pid names the run; a retry keeps the `testId`.
*/
function ownerOf(testInfo, run = String(process.ppid)) {
	return {
		run,
		test: testInfo.testId,
		title: testInfo.titlePath.join(" › ")
	};
}
/**
* The folder a test's screenshots go under: its project's name when the config has several
* projects, which run the same tests (say desktop and mobile) and would otherwise write the same
* names over each other.
*/
function projectFolder(testInfo) {
	return testInfo.config.projects.length > 1 && testInfo.project.name ? testInfo.project.name : void 0;
}
/**
* `@playwright/test`'s `test` with a `visualtests` fixture:
*
* ```ts
* import { test } from "@visualtests/playwright";
* test("home", async ({ page, visualtests }) => {
*   await page.goto("/");
*   await visualtests.screenshot("pages/home", { mask: [".clock"] });
* });
* ```
*/
const test = test$1.extend(fixtures());
/** The fixture definitions `test` is extended with, for composing into another `test.extend`. */
function fixtures() {
	return {
		visualtestsDir: ["visualtests", { option: true }],
		visualtestsFreeze: [{}, { option: true }],
		page: async ({ page, visualtestsFreeze }, use) => {
			if (visualtestsFreeze !== false) await freeze(page, visualtestsFreeze);
			await use(page);
		},
		visualtests: async ({ page, visualtestsDir }, use, testInfo) => {
			await use(await setupVisualtests(page, {
				visualtestsDir,
				visualtestsFreeze: false,
				project: projectFolder(testInfo),
				owner: ownerOf(testInfo)
			}));
		}
	};
}
export { DEFAULT_VIEWPORTS, FROZEN_TIME, OWNERS_FILE, StoryOptionsSchema, captureLadle, captureMeta, expect, fixtures, freeze, geometry, listStories, mergeSidecar, ownerOf, projectFolder, readSidecar, screenshot, selected, serveStatic, setupVisualtests, stabilize, storyViewports, test, toIgnoreRects, waitForStory, watchStoryPage };
