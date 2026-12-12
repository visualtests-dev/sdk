# @visualtests/playwright

Deterministic screenshots for visualtests, from Playwright tests or from Ladle stories. Capture
writes PNGs and a `visualtests.json` sidecar to a directory; `visualtests upload <dir>` sends them.
Capture never touches the network, so Playwright's sharding, retries and `--last-failed` work as
usual.

Every screenshot is:

- **stabilised:** animations, transitions and the caret off (injected CSS plus Playwright's
  `animations: "disabled"`); web fonts and images loaded (lazy images made eager); the network
  idle; and the page the same size on two consecutive checks;
- **frozen** when you ask (the fixture and `captureLadle` do by default): `Date` fixed through
  `page.clock`, `Math.random` seeded, and optionally timers stopped;
- **masked:** `mask` elements are painted over and `ignore` elements left visible; both become
  ignore rectangles in image pixels (scroll offset and device scale factor included) that the
  comparison skips;
- **checked:** captured twice; if the two differ, it's marked `unstable` and the reviewer sees it;
- **described:** browser and version, viewport, device scale factor, OS and architecture are
  recorded, so a comparison can show when the environment changed.

`@playwright/test` (>= 1.50) is a peer dependency. Install the browser once with
`pnpm exec playwright install chromium`.

## In Playwright tests

```ts
// tests/visual.spec.ts
import { expect, test } from "@visualtests/playwright";

test("pricing page", async ({ page, visualtests }) => {
	await page.goto("/pricing");
	await visualtests.screenshot("pages/pricing", {
		fullPage: true,
		mask: [".live-chat", page.getByTestId("avatar")], // painted over and ignored
		ignore: [".carousel"], // ignored, left visible
	});
});
```

```ts
// playwright.config.ts: options for the fixture
import { defineConfig } from "@playwright/test";
import type { VisualtestsOptions } from "@visualtests/playwright";

export default defineConfig<VisualtestsOptions>({
	use: {
		visualtestsDir: "visualtests", // default
		visualtestsFreeze: { time: "2026-01-01T00:00:00Z" }, // or false; { timers: true } stops timers too
	},
});
```

```bash
pnpm exec playwright test
pnpm exec visualtests upload visualtests --suite pages
```

With several projects (say `desktop` and `mobile`), which run the same tests, each project's
screenshots go in a folder named after it (`mobile/pages/pricing`), so they don't overwrite each
other. With one project, names are used as given.

Each screenshot's sidecar entry is merged into `visualtests.json` under a lock as it's taken, so
parallel workers and retries are safe and there is no `afterAll` to forget. Start from an empty
directory (or delete it) so screenshots of removed tests don't linger.

Without the fixture: `screenshot(page, name, options)`, `stabilize(page)` and `freeze(page)` (call
`freeze` before `page.goto`). Compose the fixture into your own with `test.extend(fixtures())`.

## Ladle stories

```bash
pnpm exec ladle build
pnpm exec visualtests-capture ladle build --out visualtests     # a build directory, served locally
pnpm exec visualtests-capture ladle http://localhost:61000 --out visualtests   # or a running Ladle
pnpm exec visualtests upload visualtests --suite components
```

Every story in `meta.json` is captured at every viewport (default `desktop=1280x800` and
`mobile=390x844`) as `stories/<story id>/<viewport>`, full page. Options: `--viewport
name=WIDTHxHEIGHT[@SCALE]` (repeatable), `--include` and `--exclude` (story id patterns with `*`),
`--concurrency`, `--timeout`, `--no-stability-check`. From code: `captureLadle({ buildDir | url,
outDir, viewports, include, exclude, concurrency })`.

A story is captured once Ladle has set `data-storyloaded` **and** removed its Suspense spinner:
Ladle sets the attribute when the story module loads, before React has replaced the fallback.

Stories can set options under `meta.visualtests` (Ladle reads `meta` statically, so use literals):

```tsx
export default {
	meta: { visualtests: { viewports: ["desktop"] } }, // names from the capture's list, or { name, width, height, deviceScaleFactor }
} satisfies StoryDefault;

Dashboard.meta = { visualtests: { mask: [".clock"], ignore: [".sparkline"], waitFor: ".chart svg" } };
Experimental.meta = { visualtests: { skip: "not ready" } };
Modal.meta = { visualtests: { fullPage: false } };
```

A story that throws, renders nothing, isn't found, never finishes rendering, or has invalid
options is reported with the reason and the run exits 1; every other story is still captured.

## Why a separate binary

`visualtests-capture` lives in this package rather than as `visualtests capture-ladle`, so the
upload CLI stays free of Playwright and its browsers: CI jobs that only upload, and users of other
capture tools, don't install them. Capturing and uploading stay separate steps either way.

## Sidecar format

```json
{
	"version": 1,
	"screenshots": {
		"stories/button--primary/desktop": {
			"ignore": [[182, 114, 87, 16]],
			"meta": {
				"browser": "chromium",
				"browser_version": "160.0.8195.19",
				"viewport": "1280x800",
				"device_scale_factor": 1,
				"os": "linux",
				"os_version": "6.8.0",
				"arch": "x64"
			},
			"unstable": true
		}
	}
}
```

Names are relative to the sidecar's directory. The schema is `SidecarSchema` in
`@visualtests/shared`. `visualtests upload` applies `ignore` and `meta`, and sends `unstable` as
`meta.unstable`.
