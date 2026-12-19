import { describe, expect, it } from "vitest";
import { liveChartLink } from "../server/scanner";

describe("telegram live chart link", () => {
  it("points at /?alert=<encoded id> on the public dashboard URL", () => {
    expect(liveChartLink("EUR/USD-buy 1")).toBe(
      "Live annotated chart: https://mmxm-alert-dashboard.onrender.com/?alert=" + encodeURIComponent("EUR/USD-buy 1"),
    );
    expect(liveChartLink("test-123")).toMatch(/^Live annotated chart: https:\/\/[^ ]+\/\?alert=test-123$/);
  });
});
