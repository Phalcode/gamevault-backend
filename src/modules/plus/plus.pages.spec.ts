import { describe, expect, it } from "vitest";

import { handoffPage } from "./plus.pages.js";

describe("handoffPage", () => {
  it("closes popups without navigating them to the app", () => {
    const html = handoffPage(
      "connected",
      "https://game.example",
      "nonce",
      true,
    );

    expect(html).toContain("BroadcastChannel");
    expect(html).toContain("window.close");
    expect(html).not.toContain("window.location.replace");
    expect(html).not.toContain("Return to GameVault+");
  });

  it("redirects a full-window sign-in back to the app", () => {
    const html = handoffPage(
      "connected",
      "https://game.example",
      "nonce",
      false,
    );

    expect(html).toContain("window.location.replace");
    expect(html).toContain("Return to GameVault+");
    expect(html).not.toContain("BroadcastChannel");
  });
});
