import { renderNotificationEmail } from "../src/utils/email-templates.js";

describe("auto-release claim email copy (#1160)", () => {
  it("describes a completed release", () => {
    const { subject, text, html } = renderNotificationEmail("auto_release_available", {
      contractId: "CCONTRACT",
      milestoneIndex: 2,
      unsubscribeUrl: "https://example.test/unsubscribe?token=t",
    });

    expect(subject).toMatch(/auto-released/i);
    expect(subject).not.toMatch(/can now be released/i);
    expect(text).toMatch(/was automatically released/i);
    expect(text).not.toMatch(/can now be released/i);
    expect(html).toMatch(/automatically released/i);
  });
});
