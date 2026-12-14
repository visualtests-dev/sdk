import { relative, sep } from "node:path";
import { expect, test as test$1 } from "@playwright/test";
import { C as writeScreenshot, E as ReportableCaptureRerunSchema, S as sidecarPath, T as toIgnoreRects, _ as geometry, a as listStories, b as stabilize, c as waitForStory, d as captureMeta, f as captureScreenshot, g as freeze, h as FROZEN_TIME, i as listLadleCaptures, l as watchStoryPage, m as screenshot, n as StoryOptionsSchema, o as selected, p as formatAnimatedImagesMeta, r as captureLadle, s as storyViewports, t as DEFAULT_VIEWPORTS, u as serveStatic, v as restore, w as documentOrigin, x as readSidecarFile, y as sanitizeUrl } from "./ladle-qOZDHMX_.mjs";
// src/fixture.ts
/**
* The fixture's setup: freeze the page (unless `visualtestsFreeze` is false; the fixtures freeze it
* earlier, when the page is made), then hand the test a `screenshot` bound to it, writing into
* `outDir`: the fixture gives the test's own output folder (`testInfo.outputDir`), which
* Playwright empties at the start of a run, so screenshots of removed tests never linger.
*/
async function setupVisualtests(page, options, report) {
	if (options.visualtestsFreeze !== false) await freeze(page, options.visualtestsFreeze);
	return { screenshot: (name, screenshotOptions) => captureScreenshot(page, options.project ? `${options.project}/${name}` : name, {
		...screenshotOptions,
		outDir: options.outDir,
		test: options.test
	}, report) };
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
		visualtestsReportImages: [true, { option: true }],
		page: async ({ page, visualtestsFreeze }, use) => {
			if (visualtestsFreeze !== false) await freeze(page, visualtestsFreeze);
			await use(page);
		},
		visualtests: async ({ page, visualtestsReportImages }, use, testInfo) => {
			const options = {
				outDir: testInfo.outputDir,
				visualtestsFreeze: false,
				project: projectFolder(testInfo),
				test: testOf(testInfo)
			};
			const fromCwd = (file) => relative(process.cwd(), file).split(sep).join("/");
			await use(await setupVisualtests(page, options, {
				rerun: ReportableCaptureRerunSchema.safeParse({
					config: testInfo.config.configFile ? fromCwd(testInfo.config.configFile) : null,
					file: fromCwd(testInfo.file),
					line: testInfo.line,
					project: testInfo.project.name,
					title_path: testInfo.titlePath,
					untagged: testInfo.tags.length === 0 || void 0
				}).data,
				images: visualtestsReportImages,
				attach: (name, attachment) => testInfo.attach(name, attachment)
			}));
		}
	};
}
export { DEFAULT_VIEWPORTS, FROZEN_TIME, StoryOptionsSchema, captureLadle, captureMeta, documentOrigin, expect, fixtures, formatAnimatedImagesMeta, freeze, geometry, listLadleCaptures, listStories, projectFolder, readSidecarFile, restore, sanitizeUrl, screenshot, selected, serveStatic, setupVisualtests, sidecarPath, stabilize, storyViewports, test, testOf, toIgnoreRects, waitForStory, watchStoryPage, writeScreenshot };
