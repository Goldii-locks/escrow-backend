import { buildConfirmUrl, buildUnsubscribeUrl, renderConfirmationEmail, renderNotificationEmail } from "../src/utils/email-templates.js";

describe("email template links (#1159)", () => {
  it("builds every template link under /api/", () => {
    const token = "abc123";
    const urls = [
      buildConfirmUrl(token),
      buildUnsubscribeUrl(token),
      renderConfirmationEmail({
        contractId: "CXXX",
        confirmUrl: buildConfirmUrl(token),
        unsubscribeUrl: buildUnsubscribeUrl(token),
      }).html,
      renderConfirmationEmail({
        contractId: "CXXX",
        confirmUrl: buildConfirmUrl(token),
        unsubscribeUrl: buildUnsubscribeUrl(token),
      }).text,
      renderNotificationEmail("delivered", {
        contractId: "CXXX",
        unsubscribeUrl: buildUnsubscribeUrl(token),
        milestoneIndex: 0,
      }).html,
      renderNotificationEmail("delivered", {
        contractId: "CXXX",
        unsubscribeUrl: buildUnsubscribeUrl(token),
        milestoneIndex: 0,
      }).text,
    ];

    // The URL builders must produce /api/ paths.
    expect(buildConfirmUrl(token)).toContain("/api/");
    expect(buildUnsubscribeUrl(token)).toContain("/api/");

    // Rendered outputs should only reference /api/ unsubscribe/confirm links.
    for (const value of urls) {
      const matches = value.match(/https?:\/\/[^\s"'<>]+/g) || [];
      for (const url of matches) {
        expect(new URL(url).pathname.startsWith("/api/")).toBe(true);
      }
    }
  });
});
