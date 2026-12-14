import { relative, sep } from "node:path";
import { expect, test as test$1 } from "@playwright/test";
import { a as ReportableCaptureRerunSchema, i as freeze, r as captureScreenshot, t as captureLadle } from "./ladle-DGWZvxMs.mjs";
// src/fixture.ts
/** Capture with Playwright's metadata when called from a test, or to a local directory from a script. */
function screenshot(page, name, { testInfo, reportImages, ...options } = {}) {
	if (!testInfo) return captureScreenshot(page, name, options);
	const project = projectFolder(testInfo);
	const fromCwd = (file) => relative(process.cwd(), file).split(sep).join("/");
	const rerun = ReportableCaptureRerunSchema.safeParse({
		config: testInfo.config.configFile ? fromCwd(testInfo.config.configFile) : null,
		file: fromCwd(testInfo.file),
		line: testInfo.line,
		project: testInfo.project.name,
		title_path: testInfo.titlePath,
		untagged: testInfo.tags.length === 0 || void 0
	}).data;
	return captureScreenshot(page, project ? `${project}/${name}` : name, {
		...options,
		outDir: testInfo.outputDir,
		test: testOf(testInfo)
	}, {
		rerun,
		images: reportImages,
		attach: (label, attachment) => testInfo.attach(label, attachment)
	});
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
		visualtestsReportImages: [true, { option: true }],
		visualtests: async ({ page, visualtestsReportImages }, use, testInfo) => {
			await use({ screenshot: (name, options) => screenshot(page, name, {
				...options,
				testInfo,
				reportImages: visualtestsReportImages
			}) });
		}
	};
}
export { captureLadle, expect, fixtures, freeze, screenshot, test };
