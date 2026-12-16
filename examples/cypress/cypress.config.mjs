import { registerVisualtests } from "@visualtests/cypress";
import { defineConfig } from "cypress";

export default defineConfig({
	trashAssetsBeforeRuns: true,
	viewportWidth: 800,
	viewportHeight: 600,
	e2e: {
		setupNodeEvents(on, config) {
			on("after:run", registerVisualtests(on, config));
		},
	},
});
