import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

// Node-only tests also guard the component choice before the browser smoke test.
describe("bypass billing UI boundary", () => {
  test("bypass never mounts live billing hooks and licensed mode retains upstream billing", () => {
    const page = readFileSync(new URL("./BillingPage.tsx", import.meta.url), "utf8");
    const wrapper = page.slice(
      page.indexOf("export const BillingPage"),
      page.indexOf("const LicensedBillingPage")
    );
    expect(wrapper).toContain("envConfig.ENTERPRISE_BYPASS");
    expect(wrapper).toContain("<OfflineBillingPage");
    expect(wrapper).toContain("<LicensedBillingPage");
    expect(wrapper).not.toContain("useGet");
    expect(page).toContain('getSelfHostedLicenseState(subscription) === "offline"');
    expect(page).toContain("useOfflineBilling");
  });

  test("explains self-hosted entitlements without advertising a license purchase", () => {
    const page = readFileSync(new URL("./OfflineBillingPage.tsx", import.meta.url), "utf8");
    expect(page).toContain("envConfig.ENTERPRISE_BYPASS");
    expect(page).toContain("Self-hosted enterprise");
    expect(page).toContain("Subscription and billing management are disabled.");
    expect(page).not.toContain("useGet");
    expect(page).toContain("OrgPermissionBillingActions.Read");
  });
});
