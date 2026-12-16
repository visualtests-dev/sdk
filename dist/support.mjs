import { t as RECORD_SCREENSHOT } from "./record-D1DnItfJ.mjs";
// src/support.ts
/** Call once from the Cypress support file. */
function registerVisualtestsCommands() {
	Cypress.Commands.add("visualScreenshot", { prevSubject: ["optional", "element"] }, (subject, name, options = {}) => {
		const { currentTest, currentRetry, spec } = Cypress;
		if (!currentTest) throw new Error("Call cy.visualScreenshot() inside a Cypress test");
		let path;
		const target = subject ? cy.wrap(subject, { log: false }) : cy;
		const nativeName = `visualtests-${globalThis.crypto.getRandomValues(/* @__PURE__ */ new Uint32Array(3)).join("-")}`;
		target.screenshot(nativeName, {
			...options,
			overwrite: false,
			onAfterScreenshot(element, details) {
				path = details.path;
				options.onAfterScreenshot?.call(this, element, details);
			}
		});
		return cy.then(() => {
			if (Cypress.config("isInteractive")) return cy.wrap(null, { log: false });
			if (!path) throw new Error(`Cypress did not save screenshot "${name}"`);
			return cy.task(RECORD_SCREENSHOT, {
				spec: spec.relative,
				titlePath: currentTest.titlePath,
				retry: currentRetry,
				name,
				path
			}, { log: false });
		});
	});
}
export { registerVisualtestsCommands };
