import { TDomainQueue } from "@app/domains/lib/jobs";
import { FakeQueue } from "@app/domains/lib/jobs/testing/fake-queue";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import { zeroProductCounters } from "@app/domains/platform/license/ce/testing/build-license";

import { InstanceFeature, InstanceType, LicenseModule, Meter, PlanFeature, PlanLimit, PlanProduct } from "../ce/module";
import { LicenseEeModule, TLicenseEeDeps } from "./module";

vi.mock("@app/lib/crypto", () => ({ verifyOfflineLicense: vi.fn() }));
vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));

const orgId = "11111111-1111-4111-8111-111111111111";

const build = async (envConfig: TLicenseEeDeps["envConfig"]) => {
  const ee = new LicenseEeModule({
    envConfig,
    instanceOrgs: { findOldestRootOrgId: async () => orgId }
  });
  const queue = new FakeQueue();
  const register = vi.fn();
  const startLocalRefresh = vi.fn(() => ({ stop: () => undefined }));
  const module = await LicenseModule.create({
    keyStore: new InMemoryKeyStore(),
    queueService: queue as unknown as TDomainQueue,
    cronJob: { register },
    isProductionMode: true,
    startLocalRefresh,
    licensePolicyService: ee.licensePolicyService,
    licenseServer: ee.licenseServerClient,
  });
  module.register({ orgDirectory: new FakeOrganizationsService(), usageCounters: zeroProductCounters() });
  module.start();
  return { ee, module, queue, register, startLocalRefresh };
};

afterEach(() => vi.unstubAllGlobals());

describe("LicenseEeModule", () => {
  test("should keep local entitlements, license billing and usage offline even with a server key", async () => {
    // Setup
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { ee, module, queue, register, startLocalRefresh } = await build({
      ENTERPRISE_BYPASS: true,
      isCloud: true,
      LICENSE_SERVER_V2_SERVICE_KEY: "configured-test-key",
      LICENSE_SERVER_URL: "https://license.invalid"
    });

    // Action
    const { licenseService, usageMeteringService } = module;
    const instance = licenseService.getInstanceEntitlements();
    const plan = await licenseService.getPlan(orgId);
    await licenseService.refreshPlan(orgId);
    module.startBackgroundSync();
    usageMeteringService.emit(orgId, Meter.UserIdentities);

    // Assert
    expect(instance.instanceType).toBe(InstanceType.EnterpriseOnPremOffline);
    expect(Object.values(InstanceFeature).every((feature) => instance.has(feature))).toBe(true);
    expect(Object.values(PlanFeature).every((feature) => plan.has(feature))).toBe(true);
    expect(Object.values(PlanProduct).every((product) => plan.allows(product))).toBe(true);
    expect(plan.grants(PlanProduct.AgentVault)).toBe(true);
    expect(Object.values(PlanLimit).every((limit) => plan.limit(limit) === null)).toBe(true);
    expect(plan.toJSON()).toMatchObject({
      slug: "enterprise",
      isOffline: true,
      auditLogsRetentionDays: null,
      agentVaultSessionLogRetentionDays: null
    });
    expect(licenseService.getInstanceEntitlements()).toBe(instance);
    expect(startLocalRefresh).not.toHaveBeenCalled();
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ name: "license-usage-flush", enabled: false }));
    expect(queue.jobs).toEqual([]);
    expect(ee.licenseServerClient.isEnabled()).toBe(false);
    await expect(ee.licenseServerClient.getCatalog(orgId)).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  test("should keep the community plan when local enterprise is off", async () => {
    // Setup
    const { module } = await build({
      ENTERPRISE_BYPASS: false,
      isCloud: false,
      LICENSE_SERVER_URL: "https://license.invalid"
    });

    // Action
    const plan = await module.licenseService.getPlan(orgId);

    // Assert
    expect(module.licenseService.getInstanceEntitlements().instanceType).toBe(InstanceType.OnPrem);
    expect(plan.has(PlanFeature.Rbac)).toBe(false);
    expect(plan.limit(PlanLimit.CertificateAuthorities)).toBe(1);
  });
});
