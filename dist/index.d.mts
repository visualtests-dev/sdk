/// <reference types="cypress" preserve="true" />
type RunResults = CypressCommandLine.CypressRunResult | CypressCommandLine.CypressFailedRunResult;
/** Register the recording task and return the callback for Cypress's after:run. */
export declare function registerVisualtests(on: Cypress.PluginEvents, { projectRoot }: Pick<Cypress.PluginConfigOptions, "projectRoot">): (results: RunResults | undefined) => Promise<void>;
export {};