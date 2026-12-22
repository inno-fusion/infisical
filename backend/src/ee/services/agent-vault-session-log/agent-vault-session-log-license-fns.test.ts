import { describe, expect, test, vi } from "vitest";

import { TPlanFeatures as TLicensePlan } from "@app/domains/platform/license/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { ObjectStorageType } from "@app/services/object-storage/object-storage-types";

import { getSessionLogEntitlement, getSessionLogRetentionDays } from "./agent-vault-session-log-license-fns";

const bypass = vi.hoisted(() => ({ enabled: false }));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({ ENTERPRISE_BYPASS: bypass.enabled }) }));

describe("getSessionLogEntitlement", () => {
  const license = (plan: Partial<TLicensePlan>) => new FakeLicenseService().setPlan("org-1", plan);

  const free = { agentVaultByoS3: false, agentVaultManagedStorage: true };
  const paid = { agentVaultByoS3: true, agentVaultManagedStorage: true, agentVaultSessionLogRetentionDays: 365 };
  const none = { agentVaultByoS3: false, agentVaultManagedStorage: false };

  test.each([
    { why: "a paid plan", plan: paid, expected: "licensed" },
    { why: "a free plan without external storage", plan: free, expected: "unlicensed" },
    { why: "a plan without any storage", plan: none, expected: "unlicensed" }
  ])("external storage: reads $why as $expected", async ({ plan, expected }) => {
    expect((await getSessionLogEntitlement(license(plan), "org-1", ObjectStorageType.External)).entitlement).toBe(
      expected
    );
  });

  test.each([
    { why: "a plan with default storage", plan: free, expected: "licensed" },
    { why: "a plan without it", plan: none, expected: "unlicensed" }
  ])("default storage: reads $why as $expected", async ({ plan, expected }) => {
    expect((await getSessionLogEntitlement(license(plan), "org-1", ObjectStorageType.Default)).entitlement).toBe(
      expected
    );
  });

  test("retention comes from the org's plan", async () => {
    const { plan } = await getSessionLogEntitlement(license(paid), "org-1", ObjectStorageType.Default);
    expect(getSessionLogRetentionDays(plan)).toBe(365);
  });

  test("bypass retains explicit unlimited logs without changing unknown-plan defaults", () => {
    bypass.enabled = true;
    try {
      expect(getSessionLogRetentionDays({ agentVaultSessionLogRetentionDays: null })).toBeNull();
      expect(getSessionLogRetentionDays({ agentVaultSessionLogRetentionDays: 90 })).toBe(90);
      expect(getSessionLogRetentionDays(null)).toBe(30);
    } finally {
      bypass.enabled = false;
    }
  });

  test("retention is 30 days when the plan doesn't say", () => {
    expect(getSessionLogRetentionDays({ agentVaultSessionLogRetentionDays: null })).toBe(30);
    expect(getSessionLogRetentionDays(null)).toBe(30);
  });
});
