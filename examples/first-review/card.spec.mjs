import { expect, test } from "@playwright/test";
import { screenshot } from "@visualtests/playwright";

test.use({ viewport: { width: 360, height: 150 } });

test("shows the team plan", async ({ page }, testInfo) => {
	await page.goto(new URL("./card.html", import.meta.url).href);
	await expect(page.getByRole("heading", { name: "Team plan" })).toBeVisible();
	await screenshot(page, "components/plan-card", { testInfo });
});
