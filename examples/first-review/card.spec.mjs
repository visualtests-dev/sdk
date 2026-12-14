import { expect, test } from "@visualtests/playwright";

test.use({ viewport: { width: 360, height: 150 } });

test("shows the team plan", async ({ page, visualtests }) => {
	await page.goto(new URL("./card.html", import.meta.url).href);
	await expect(page.getByRole("heading", { name: "Team plan" })).toBeVisible();
	await visualtests.screenshot("components/plan-card");
});
