it("shows the team plan", () => {
	cy.visit("visual/card.html");
	cy.contains("h2", "Team plan").should("be.visible");
	cy.get("article").visualScreenshot("components/plan-card");
});
