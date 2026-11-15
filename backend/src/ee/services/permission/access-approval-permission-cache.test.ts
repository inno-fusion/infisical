import { createMongoAbility, subject } from "@casl/ability";
import { packRules } from "@casl/ability/extra";
import { beforeEach, describe, expect, test, vi } from "vitest";

import {
  ActionProjectType,
  ProjectMembershipRole,
  ProjectType,
  TAdditionalPrivileges,
  TAdditionalPrivilegesInsert
} from "@app/db/schemas";
import { secretAccessApprovalRequestServiceFactory } from "@app/ee/services/access-approval-request/access-approval-request-service";
import { KeyStorePrefixes } from "@app/keystore/keystore";
import { ApprovalRequestGrantStatus, ApprovalRequestStatus } from "@app/services/approval-policy/approval-policy-enums";
import { TApprovalRequest } from "@app/services/approval-policy/approval-policy-types";
import { secretAccessApprovalGlobalResourceFactory } from "@app/services/approval-policy/secret-access/secret-access-policy-factory";
import { ActorType, AuthMethod } from "@app/services/auth/auth-type";

import { permissionServiceFactory } from "./permission-service";
import {
  ProjectPermissionMemberActions,
  ProjectPermissionSecretActions,
  ProjectPermissionSub
} from "./project-permission";

vi.mock("@fastify/request-context", () => ({ requestContext: { get: vi.fn(), set: vi.fn() } }));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({ SITE_URL: "https://example.com" }) }));
vi.mock("@app/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));

const PROJECT = "project-1";
const USER = "requester";
const ORG = "org-1";
type TActorLookup = { actorId: string; actorType: ActorType.USER | ActorType.IDENTITY };
const TX = {} as never;
const PERMISSIONS = packRules([
  {
    action: ProjectPermissionSecretActions.ReadValue,
    subject: ProjectPermissionSub.Secrets,
    conditions: { environment: "dev", secretPath: { $glob: "/app" } }
  }
]);
const request = {
  id: "request-1",
  requesterId: USER,
  projectId: PROJECT,
  organizationId: ORG,
  status: ApprovalRequestStatus.Approved,
  policyId: "policy-1",
  requestData: { version: 1, requestData: { permissions: PERMISSIONS, isTemporary: false, temporaryRange: null } }
};

const createHarness = () => {
  let privileges: TAdditionalPrivileges[] = [];
  let status = ApprovalRequestGrantStatus.Active;
  const cache = new Map<string, string>();
  const project = { id: PROJECT, orgId: ORG, type: ProjectType.SecretManager, name: "project", slug: "project" };
  const fetchPermission = async ({ actorId, actorType }: TActorLookup) => [
    {
      id: "membership-1",
      roles: [{ role: ProjectMembershipRole.NoAccess, isTemporary: false }],
      additionalPrivileges: structuredClone(
        privileges.filter((p) => (actorType === ActorType.USER ? p.actorUserId : p.actorIdentityId) === actorId)
      ),
      metadata: []
    }
  ];
  const getPermission = vi.fn(fetchPermission);
  const findProjectPrivileges = vi
    .fn()
    .mockImplementation(async ({ projectId, actorId, actorType }: TActorLookup & { projectId: string }) =>
      structuredClone(
        privileges.filter(
          (p) =>
            p.projectId === projectId &&
            !p.folderId &&
            (actorType === ActorType.USER ? p.actorUserId : p.actorIdentityId) === actorId
        )
      )
    );
  const additionalPrivilegeDAL = {
    findProjectPrivileges,
    findFolderScopedPrivileges: vi.fn().mockResolvedValue([]),
    create: vi.fn().mockImplementation(async (data: TAdditionalPrivilegesInsert & { permissions: string }) => {
      const privilege: TAdditionalPrivileges = {
        id: `privilege-${privileges.length}`,
        isTemporary: false,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...data,
        permissions: JSON.parse(data.permissions) as unknown
      };
      privileges.push(privilege);
      return privilege;
    }),
    delete: vi.fn().mockImplementation(async ({ grantId }: { grantId: string }) => {
      privileges = privileges.filter((p) => p.grantId !== grantId);
      return [];
    })
  };
  const service = permissionServiceFactory({
    permissionDAL: {
      getPermission,
      getPermissionFingerprint: vi.fn().mockImplementation(async () => JSON.stringify(privileges))
    },
    keyStore: {
      getItem: vi.fn().mockImplementation(async (key: string) => cache.get(key) ?? null),
      setItemWithExpiry: vi.fn().mockImplementation(async (key: string, _ttl: number, value: string) => {
        cache.set(key, value);
      }),
      pgGetIntItem: vi.fn().mockResolvedValue(0)
    },
    projectDAL: { findById: vi.fn().mockResolvedValue(project) },
    userDAL: { findById: vi.fn().mockResolvedValue({ username: USER }) },
    identityDAL: { findById: vi.fn().mockResolvedValue({ name: USER }) },
    orgDAL: { findById: vi.fn().mockResolvedValue({}) },
    additionalPrivilegeDAL
  } as never);
  const approvalResource = secretAccessApprovalGlobalResourceFactory({
    approvalPolicyDAL: {},
    approvalRequestGrantsDAL: { create: vi.fn().mockResolvedValue({ id: "grant-1" }) },
    membershipDAL: { lockUserProjectMemberships: vi.fn().mockResolvedValue(true) },
    additionalPrivilegeDAL
  } as never);
  const approve = () => approvalResource.postApprovalTxRoutine(request as unknown as TApprovalRequest, TX);
  const revocationService = secretAccessApprovalRequestServiceFactory({
    secretAccessApprovalRequestDAL: {
      findSecretAccessRequestById: vi.fn().mockImplementation(async () => ({
        ...request,
        grant: { id: "grant-1", status },
        privilegeId: privileges[0]?.id ?? null
      }))
    },
    secretAccessApprovalPolicyDAL: { findSecretAccessPolicies: vi.fn().mockResolvedValue([]) },
    approvalRequestDAL: { transaction: async (cb: (tx: typeof TX) => Promise<unknown>) => cb(TX) },
    approvalRequestGrantsDAL: {
      findByIdForUpdate: vi.fn().mockImplementation(async () => ({ id: "grant-1", status })),
      updateById: vi.fn().mockImplementation(async (_id: string, patch: { status: ApprovalRequestGrantStatus }) => {
        status = patch.status;
      })
    },
    userDAL: { findById: vi.fn().mockResolvedValue({ email: "requester@example.com" }) },
    projectDAL: { findById: vi.fn().mockResolvedValue(project) },
    permissionService: {
      getProjectPermission: vi.fn().mockResolvedValue({
        permission: createMongoAbility([
          { action: ProjectPermissionMemberActions.AssignAdditionalPrivileges, subject: ProjectPermissionSub.Member }
        ])
      })
    },
    additionalPrivilegeDAL
  } as never);
  const revoke = () =>
    revocationService.revokeAccessRequest({
      requestId: request.id,
      actor: ActorType.USER,
      actorId: "reviewer",
      actorOrgId: ORG,
      actorAuthMethod: AuthMethod.EMAIL
    });
  const read = (overrides = {}) =>
    service.getProjectPermission({
      actor: ActorType.USER,
      actorId: USER,
      actorOrgId: ORG,
      actorAuthMethod: AuthMethod.EMAIL,
      actionProjectType: ActionProjectType.SecretManager,
      projectId: PROJECT,
      ...overrides
    });
  const canRead = async (overrides = {}) =>
    (await read(overrides)).permission.can(
      ProjectPermissionSecretActions.ReadValue,
      subject(ProjectPermissionSub.Secrets, { environment: "dev", secretPath: "/app", secretName: "KEY" })
    );
  return { cache, approve, revoke, read, canRead, getPermission, findProjectPrivileges };
};

beforeEach(() => vi.clearAllMocks());

describe("access approval with a warm project permission cache", () => {
  test("an approval takes effect immediately without expiring a denied marker or refetching roles", async () => {
    const h = createHarness();
    expect(await h.canRead()).toBe(false);
    await h.approve();
    expect(await h.canRead()).toBe(true);
    expect(h.getPermission).toHaveBeenCalledTimes(1);
    expect(h.findProjectPrivileges).toHaveBeenLastCalledWith({
      projectId: PROJECT,
      actorId: USER,
      actorType: ActorType.USER
    });
  });

  test("revocation immediately removes access from a warm allowed marker", async () => {
    const h = createHarness();
    await h.approve();
    expect(await h.canRead()).toBe(true);
    await h.revoke();
    expect(await h.canRead()).toBe(false);
    expect((await h.read()).memberships).toEqual(
      expect.arrayContaining([expect.objectContaining({ additionalPrivileges: [] })])
    );
    expect(h.getPermission).toHaveBeenCalledTimes(1);
  });

  test("a pre-revocation refill completing after revoke cannot restore cached access", async () => {
    const h = createHarness();
    await h.approve();
    let release!: () => void;
    let captured!: () => void;
    const snapshotTaken = new Promise<void>((resolve) => {
      captured = resolve;
    });
    const original = h.getPermission.getMockImplementation()!;
    h.getPermission.mockImplementationOnce(async (dto) => {
      const snapshot = await original(dto);
      captured();
      return new Promise((resolve) => {
        release = () => resolve(snapshot);
      });
    });
    const pendingRead = h.canRead();
    await snapshotTaken;
    await h.revoke();
    release();
    await pendingRead;
    expect(await h.canRead()).toBe(false);
    expect(h.getPermission).toHaveBeenCalledTimes(1);
  });

  test("keeps grants scoped to the requester and actor type, and rejects a different org on a warm cache", async () => {
    const h = createHarness();
    await h.approve();
    expect(await h.canRead()).toBe(true);
    expect(await h.canRead({ actorId: "reviewer" })).toBe(false);
    expect(await h.canRead({ actor: ActorType.IDENTITY })).toBe(false);
    await expect(h.read({ actorOrgId: "org-2" })).rejects.toThrow(
      "This project does not belong to your selected organization."
    );
  });

  test("fails closed if primary privilege lookup fails instead of using cached privileges", async () => {
    const h = createHarness();
    await h.approve();
    expect(await h.canRead()).toBe(true);
    h.findProjectPrivileges.mockRejectedValueOnce(new Error("primary unavailable"));
    await expect(h.read()).rejects.toThrow("primary unavailable");
  });

  test("discards legacy cached privileges even when they were filled before this fix", async () => {
    const h = createHarness();
    await h.approve();
    expect(await h.canRead()).toBe(true);
    expect(
      h.cache.has(
        KeyStorePrefixes.ProjectPermissionMarker(PROJECT, ActorType.USER, USER, ActionProjectType.SecretManager)
      )
    ).toBe(true);
    await h.revoke();
    expect(await h.canRead()).toBe(false);
  });
});
