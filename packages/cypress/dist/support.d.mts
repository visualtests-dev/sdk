/// <reference types="cypress" preserve="true" />
declare global {
  namespace Cypress {
    interface Chainable {
      /** Capture the page or element under a stable Visualtests name. */
      visualScreenshot(name: string, options?: Partial<Loggable & Timeoutable & Omit<ScreenshotOptions, "overwrite">>): Chainable<null>;
    }
  }
}
/** Call once from the Cypress support file. */
export declare function registerVisualtestsCommands(): void;