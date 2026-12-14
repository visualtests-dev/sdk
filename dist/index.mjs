import { expect, test as test$1 } from "@playwright/test";
import { S as toIgnoreRects, _ as sanitizeUrl, a as selected, b as sidecarPath, c as watchStoryPage, d as formatAnimatedImagesMeta, f as screenshot, g as restore, h as geometry, i as listStories, l as serveStatic, m as freeze, n as StoryOptionsSchema, o as storyViewports, p as FROZEN_TIME, r as captureLadle, s as waitForStory, t as DEFAULT_VIEWPORTS, u as captureMeta, v as stabilize, x as writeScreenshot, y as readSidecarFile } from "./ladle-Bhykkbw7.mjs";
// src/fixture.ts
/**
* The fixture's setup: freeze the page (unless `visualtestsFreeze` is false; the fixtures freeze it
* earlier, when the page is made), then hand the test a `screenshot` bound to it, writing into
* `outDir`: the fixture gives the test's own output folder (`testInfo.outputDir`), which
* Playwright empties at the start of a run, so screenshots of removed tests never linger.
*/
async function setupVisualtests(page, options) {
	if (options.visualtestsFreeze !== false) await freeze(page, options.visualtestsFreeze);
	return { screenshot: (name, screenshotOptions) => screenshot(page, options.project ? `${options.project}/${name}` : name, {
		...screenshotOptions,
		outDir: options.outDir,
		test: options.test
	}) };
}
/**
* The test taking screenshots, recorded in each sidecar. Its title (project, file, describes,
* test) names the test across retries and `--repeat-each` repeats, whose `testId`s differ, and
* Playwright refuses two tests with the same title, so `visualtests upload` compares titles.
*/
function testOf(testInfo) {
	return {
		id: testInfo.testId,
		title: [testInfo.project.name, ...testInfo.titlePath].filter(Boolean).join(" › "),
		retry: testInfo.retry,
		repeat: testInfo.repeatEachIndex
	};
}
/**
* The folder in a test's screenshot names: its project's name when the config has several
* projects, which run the same tests (say desktop and mobile) and would otherwise take the same
* names.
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
		visualtestsFreeze: [{}, { option: true }],
		page: async ({ page, visualtestsFreeze }, use) => {
			if (visualtestsFreeze !== false) await freeze(page, visualtestsFreeze);
			await use(page);
		},
		visualtests: async ({ page }, use, testInfo) => {
			await use(await setupVisualtests(page, {
				outDir: testInfo.outputDir,
				visualtestsFreeze: false,
				project: projectFolder(testInfo),
				test: testOf(testInfo)
			}));
		}
	};
}
export { DEFAULT_VIEWPORTS, FROZEN_TIME, StoryOptionsSchema, captureLadle, captureMeta, expect, fixtures, formatAnimatedImagesMeta, freeze, geometry, listStories, projectFolder, readSidecarFile, restore, sanitizeUrl, screenshot, selected, serveStatic, setupVisualtests, sidecarPath, stabilize, storyViewports, test, testOf, toIgnoreRects, waitForStory, watchStoryPage, writeScreenshot };
