import { MongoAbility, RawRuleOf } from "@casl/ability";
import { packRules } from "@casl/ability/extra";
import { afterEach, describe, expect, test, vi } from "vitest";

import {
  ActionProjectType,
  ProjectMembershipRole,
  ProjectType,
  SecretType,
  TAdditionalPrivileges
} from "@app/db/schemas";
import { permissionServiceFactory } from "@app/ee/services/permission/permission-service";
import {
  ProjectPermissionSecretActions as Actions,
  ProjectPermissionSet,
  ProjectPermissionSub
} from "@app/ee/services/permission/project-permission";
import { KeyStorePrefixes } from "@app/keystore/keystore";
import { RequestContextKey } from "@app/lib/request-context/request-context-keys";
import { ActorType, AuthMethod } from "@app/services/auth/auth-type";
import { OauthScope } from "@app/services/oauth-client/oauth-scope";
import { PersonalOverridesBehavior, SecretImportReferencesBehavior } from "@app/services/secret/secret-types";

import { TSecretV2BridgeDALFactory } from "./secret-v2-bridge-dal";
import { secretV2BridgeServiceFactory } from "./secret-v2-bridge-service";
import { TGetSecretsDTO } from "./secret-v2-bridge-types";

const { context } = vi.hoisted(() => ({ context: new Map<string, unknown>() }));
vi.mock("@fastify/request-context", () => ({
  requestContext: {
    get: (key: string) => context.get(key),
    set: (key: string, value: unknown) => context.set(key, value)
  }
}));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({ SITE_URL: "https://example.com" }) }));
vi.mock("@app/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const PROJECT = "project-1";
const ORG = "org-1";
const ACTOR = "actor-1";
const NOW = new Date("2026-11-15T00:00:00Z");
type TActorLookup = { projectId: string; actorId: string; actorType: ActorType.USER | ActorType.IDENTITY };
type TSecretRules = RawRuleOf<MongoAbility<ProjectPermissionSet>>[];
const readRules = (secretName?: string): TSecretRules => [
  {
    action: Actions.DescribeAndReadValue,
    subject: ProjectPermissionSub.Secrets,
    conditions: { environment: "dev", secretPath: "/app", ...(secretName ? { secretName } : {}) }
  }
];
const dto: TGetSecretsDTO = {
  projectId: PROJECT,
  actor: ActorType.USER,
  actorId: ACTOR,
  actorOrgId: ORG,
  actorAuthMethod: AuthMethod.EMAIL,
  environment: "dev",
  path: "/app",
  viewSecretValue: true,
  personalOverridesBehavior: PersonalOverridesBehavior.NeverInclude,
  secretImportReferencesBehavior: SecretImportReferencesBehavior.SourceEnvironment,
  includeImports: false
};

const setup = (actor: ActorType.USER | ActorType.IDENTITY | ActorType.SERVICE = ActorType.USER) => {
  const cache = new Map<string, string | Buffer>();
  const hashes = new Map<string, Map<string, string>>();
  let privileges: TAdditionalPrivileges[] = [];
  const grant = (rules = readRules(), overrides: Partial<TAdditionalPrivileges> = {}) => {
    privileges = [
      {
        id: "grant-1",
        name: "approved secret access",
        projectId: PROJECT,
        actorUserId: actor === ActorType.USER ? ACTOR : null,
        actorIdentityId: actor === ActorType.IDENTITY ? ACTOR : null,
        permissions: packRules(rules),
        isTemporary: false,
        createdAt: NOW,
        updatedAt: NOW,
        ...overrides
      }
    ];
  };
  grant();
  const revoke = () => {
    privileges = [];
  };
  const keyStore = {
    getItem: vi.fn(async (key: string) => {
      const value = cache.get(key);
      return typeof value === "string" ? value : null;
    }),
    getItemBuffer: vi.fn(async (key: string) => {
      const value = cache.get(key);
      return Buffer.isBuffer(value) ? value : null;
    }),
    setItemWithExpiry: vi.fn(async (key: string, _ttl: number | string, value: string | number | Buffer) => {
      cache.set(key, Buffer.isBuffer(value) ? value : String(value));
      return "OK" as const;
    }),
    setExpiry: vi.fn(async () => 1),
    deleteItem: vi.fn(async (key: string) => Number(cache.delete(key))),
    pgGetIntItem: vi.fn(async () => 0),
    hashGet: vi.fn(async (key: string, field: string) => hashes.get(key)?.get(field) ?? null),
    hashSet: vi.fn(async (key: string, field: string, value: string) => {
      const hash = hashes.get(key) ?? new Map<string, string>();
      hash.set(field, value);
      hashes.set(key, hash);
      return 1;
    })
  };
  // The replica snapshot and its fingerprint deliberately stay unchanged after grants change.
  const replicaPrivileges = structuredClone(privileges);
  const getPermission = vi.fn(async () => [
    {
      id: "membership-1",
      roles: [{ role: ProjectMembershipRole.NoAccess, isTemporary: false }],
      additionalPrivileges: structuredClone(replicaPrivileges),
      metadata: []
    }
  ]);
  const getPermissionFingerprint = vi.fn(async () => "unchanged-replica-fingerprint");
  const findProjectPrivileges = vi.fn(async ({ projectId, actorId, actorType }: TActorLookup) =>
    structuredClone(
      privileges.filter(
        (p) =>
          p.projectId === projectId && (actorType === ActorType.USER ? p.actorUserId : p.actorIdentityId) === actorId
      )
    )
  );
  const projectDAL = {
    findById: vi.fn(async () => ({
      id: PROJECT,
      orgId: ORG,
      type: ProjectType.SecretManager,
      name: PROJECT,
      slug: PROJECT
    }))
  };
  const serviceTokenDAL = {
    findById: vi.fn(async () => ({
      projectId: PROJECT,
      scopes: [{ environment: "dev", secretPath: "/app" }],
      permissions: ["read"]
    }))
  };
  const permissions = permissionServiceFactory({
    permissionDAL: { getPermission, getPermissionFingerprint },
    keyStore,
    projectDAL,
    userDAL: { findById: vi.fn(async () => ({ username: ACTOR })) },
    identityDAL: { findById: vi.fn(async () => ({ name: ACTOR })) },
    orgDAL: { findById: vi.fn(async () => ({})) },
    additionalPrivilegeDAL: { findProjectPrivileges, findFolderScopedPrivileges: vi.fn(async () => []) },
    serviceTokenDAL
  } as never);
  const getProjectPermission = vi.spyOn(permissions, "getProjectPermission");
  const getProjectPermissionFingerprint = vi.spyOn(permissions, "getProjectPermissionFingerprint");
  const findByFolderIds = vi.fn<TSecretV2BridgeDALFactory["findByFolderIds"]>().mockResolvedValue(
    ["REVOKED", "RETAINED"].map((key) => ({
      id: key,
      _id: key,
      key,
      folderId: "folder-1",
      version: 1,
      type: SecretType.Shared,
      encryptedValue: Buffer.from(`${key}-value`),
      createdAt: NOW,
      updatedAt: NOW,
      isHoneyTokenSecret: false,
      isRotatedSecret: false,
      rotationId: "",
      secretMetadata: [],
      tags: []
    }))
  );
  const kmsService = {
    createCipherPairWithDataKey: vi.fn(async () => ({
      encryptor: ({ plainText }: { plainText: Buffer }) => ({ cipherTextBlob: plainText }),
      decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob
    }))
  };
  const service = secretV2BridgeServiceFactory({
    secretDAL: { findByFolderIds },
    folderDAL: { findBySecretPath: vi.fn(async () => ({ id: "folder-1" })) },
    secretImportDAL: { findByFolderIds: vi.fn(async () => []) },
    permissionService: permissions,
    kmsService,
    projectDAL,
    keyStore
  } as never);
  const read = (overrides: Partial<TGetSecretsDTO> = {}) => service.getSecrets({ ...dto, actor, ...overrides });
  return {
    read,
    grant,
    revoke,
    cache,
    keyStore,
    kmsService,
    getPermission,
    getProjectPermission,
    getProjectPermissionFingerprint,
    findProjectPrivileges,
    findByFolderIds,
    serviceTokenDAL
  };
};

afterEach(() => {
  context.clear();
  vi.useRealTimers();
});

describe("conditional secret GET authorization with warm permission and response caches", () => {
  test.each([ActorType.USER, ActorType.IDENTITY] as const)(
    "%s revocation denies both ordinary and conditional reads immediately",
    async (actor) => {
      const h = setup(actor);
      const warm = await h.read();
      expect(warm.secrets.map(({ secretKey }) => secretKey)).toEqual(["REVOKED", "RETAINED"]);
      h.revoke();

      await expect(h.read()).rejects.toThrow();
      await expect(h.read({ ifNoneMatch: warm.etag })).rejects.toThrow();
      expect(h.findProjectPrivileges).toHaveBeenCalledTimes(3);
      expect(h.getPermission).toHaveBeenCalledTimes(1);
      expect(h.getProjectPermissionFingerprint).toHaveBeenCalledTimes(1);
      expect(h.keyStore.hashGet).not.toHaveBeenCalled();
    }
  );

  test.each([false, true])(
    "a reduced grant cannot reuse the broader ETag while describe access remains (imports=%s)",
    async (includeImports) => {
      const h = setup();
      const warm = await h.read({ includeImports });
      h.grant(readRules("RETAINED"));

      const reduced = await h.read({ includeImports, ifNoneMatch: warm.etag });
      expect(reduced.notModified).not.toBe(true);
      expect(reduced.secrets.map(({ secretKey }) => secretKey)).toEqual(["RETAINED"]);
      expect(reduced.etag).not.toBe(warm.etag);
      expect(h.findProjectPrivileges).toHaveBeenCalledTimes(2);
      expect(h.getPermission).toHaveBeenCalledTimes(1);
      expect(h.getProjectPermissionFingerprint).toHaveBeenCalledTimes(1);
      expect(h.keyStore.hashSet.mock.calls[0][1]).not.toBe(h.keyStore.hashSet.mock.calls[1][1]);
      expect(await h.read({ includeImports, ifNoneMatch: reduced.etag })).toMatchObject({ notModified: true });
    }
  );

  test("revoking staging while dev remains granted returns an empty staging body, not 304", async () => {
    const h = setup();
    const devRules = readRules();
    h.grant([
      ...devRules,
      ...devRules.map((rule) => ({ ...rule, conditions: { environment: "staging", secretPath: "/app" } }))
    ]);
    const staging = await h.read({ environment: "staging" });
    expect(staging.secrets).toHaveLength(2);
    h.grant(devRules);

    const revoked = await h.read({ environment: "staging", ifNoneMatch: staging.etag });
    expect(revoked.notModified).not.toBe(true);
    expect({ secrets: revoked.secrets, imports: revoked.imports }).toEqual({ secrets: [], imports: [] });
    expect(revoked.etag).not.toBe(staging.etag);
    expect((await h.read()).secrets).toHaveLength(2);
    expect(h.getPermission).toHaveBeenCalledTimes(1);
    expect(h.getProjectPermissionFingerprint).toHaveBeenCalledTimes(1);
  });

  test("retaining only describe permission does not validate an old value-bearing ETag", async () => {
    const h = setup();
    const warm = await h.read();
    h.grant([{ action: Actions.DescribeSecret, subject: ProjectPermissionSub.Secrets }]);

    await expect(h.read({ ifNoneMatch: warm.etag })).rejects.toThrow();
    expect(h.findByFolderIds).toHaveBeenCalledTimes(2);
  });

  test("reduced value access preserves masking instead of reusing the old response", async () => {
    const h = setup();
    const request = { throwOnMissingReadValuePermission: false };
    const warm = await h.read(request);
    h.grant([{ action: Actions.DescribeSecret, subject: ProjectPermissionSub.Secrets }]);

    const masked = await h.read({ ...request, ifNoneMatch: warm.etag });
    expect(masked.notModified).not.toBe(true);
    expect(masked.secrets).toHaveLength(2);
    expect(masked.secrets.every(({ secretValueHidden }) => secretValueHidden)).toBe(true);
    expect(masked.secrets.every(({ secretValue }) => !secretValue.includes("-value"))).toBe(true);
  });

  test.each([ActorType.USER, ActorType.IDENTITY, ActorType.SERVICE] as const)(
    "unchanged authorized %s polls still avoid decryption and secret reads",
    async (actor) => {
      const h = setup(actor);
      const warm = await h.read();

      expect(await h.read({ ifNoneMatch: warm.etag })).toEqual({
        notModified: true,
        etag: warm.etag,
        secrets: [],
        imports: []
      });
      expect(h.getProjectPermission).toHaveBeenCalledTimes(2);
      expect(h.getProjectPermission).toHaveBeenLastCalledWith({
        actor,
        actorId: ACTOR,
        actorOrgId: ORG,
        actorAuthMethod: AuthMethod.EMAIL,
        projectId: PROJECT,
        actionProjectType: ActionProjectType.SecretManager
      });
      expect(h.kmsService.createCipherPairWithDataKey).toHaveBeenCalledTimes(1);
      expect(h.findByFolderIds).toHaveBeenCalledTimes(1);
      expect(h.getProjectPermission.mock.invocationCallOrder[1]).toBeLessThan(
        h.keyStore.hashGet.mock.invocationCallOrder[0]
      );
      if (actor === ActorType.SERVICE) expect(h.serviceTokenDAL.findById).toHaveBeenCalledTimes(2);
      else expect(h.findProjectPrivileges).toHaveBeenCalledTimes(2);
    }
  );

  test.each([ActorType.USER, ActorType.IDENTITY] as const)(
    "%s primary privilege failure propagates instead of returning 304",
    async (actor) => {
      const h = setup(actor);
      const warm = await h.read();
      const error = new Error("primary privilege database unavailable");
      h.findProjectPrivileges.mockRejectedValueOnce(error);

      await expect(h.read({ ifNoneMatch: warm.etag })).rejects.toBe(error);
      expect(h.keyStore.hashGet).not.toHaveBeenCalled();
    }
  );

  test("a service token scope change invalidates its warm ETag even when describe is still allowed elsewhere", async () => {
    const h = setup(ActorType.SERVICE);
    const warm = await h.read();
    h.serviceTokenDAL.findById.mockResolvedValueOnce({
      projectId: PROJECT,
      scopes: [{ environment: "staging", secretPath: "/app" }],
      permissions: ["read"]
    });

    const narrowed = await h.read({ ifNoneMatch: warm.etag });
    expect(narrowed.notModified).not.toBe(true);
    expect({ secrets: narrowed.secrets, imports: narrowed.imports }).toEqual({ secrets: [], imports: [] });
  });

  test("a service token lookup failure propagates instead of returning 304", async () => {
    const h = setup(ActorType.SERVICE);
    const warm = await h.read();
    const error = new Error("service token database unavailable");
    h.serviceTokenDAL.findById.mockRejectedValueOnce(error);

    await expect(h.read({ ifNoneMatch: warm.etag })).rejects.toBe(error);
    expect(h.keyStore.hashGet).not.toHaveBeenCalled();
  });

  test("an identity without membership cannot reuse a user's warm ETag with the same actor identifier", async () => {
    const h = setup();
    const warm = await h.read();
    h.getPermission.mockResolvedValueOnce([]);

    await expect(h.read({ actor: ActorType.IDENTITY, ifNoneMatch: warm.etag })).rejects.toMatchObject({
      name: "ProjectMembershipNotFound"
    });
    expect(h.keyStore.hashGet).not.toHaveBeenCalled();
  });

  test.each([ActorType.USER, ActorType.IDENTITY, ActorType.SERVICE] as const)(
    "%s cannot validate a warmed ETag in another organization",
    async (actor) => {
      const h = setup(actor);
      const warm = await h.read();

      await expect(h.read({ actorOrgId: "other-org", ifNoneMatch: warm.etag })).rejects.toThrow();
      expect(h.keyStore.hashGet).not.toHaveBeenCalled();
    }
  );

  test("a temporary grant expiring inside the fingerprint window invalidates conditional access", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const h = setup();
    h.grant(readRules(), { isTemporary: true, temporaryAccessEndTime: new Date("2026-11-15T00:00:01Z") });
    const warm = await h.read();
    vi.setSystemTime(new Date("2026-11-15T00:00:01Z"));

    await expect(h.read({ ifNoneMatch: warm.etag })).rejects.toThrow();
    expect(h.getPermission).toHaveBeenCalledTimes(1);
    expect(h.getProjectPermissionFingerprint).toHaveBeenCalledTimes(1);
    expect(h.findProjectPrivileges).toHaveBeenCalledTimes(2);
  });

  test("OAuth scope denial cannot reuse a first-party session ETag", async () => {
    const h = setup();
    const warm = await h.read();
    context.set(RequestContextKey.OauthScopes, []);

    await expect(h.read({ ifNoneMatch: warm.etag })).rejects.toThrow();
    expect(h.keyStore.hashGet).not.toHaveBeenCalled();
  });

  test("a changed effective OAuth ability uses a new ETag field even when the body is identical", async () => {
    const h = setup();
    h.grant([...readRules(), { action: Actions.Create, subject: ProjectPermissionSub.Secrets }]);
    const warm = await h.read();
    context.set(RequestContextKey.OauthScopes, [OauthScope.SecretsRead]);

    const narrowed = await h.read({ ifNoneMatch: warm.etag });
    expect(narrowed.notModified).not.toBe(true);
    expect(narrowed.etag).toBe(warm.etag);
    expect(h.findByFolderIds).toHaveBeenCalledTimes(2);
    expect(h.keyStore.hashSet.mock.calls[0][1]).not.toBe(h.keyStore.hashSet.mock.calls[1][1]);
    expect(await h.read({ ifNoneMatch: narrowed.etag })).toMatchObject({ notModified: true });
  });

  test("user and identity actors with the same identifier and ability do not share ETag or body caches", async () => {
    const h = setup();
    const warm = await h.read();
    h.grant(readRules(), { actorUserId: null, actorIdentityId: ACTOR });

    const identity = await h.read({ actor: ActorType.IDENTITY, ifNoneMatch: warm.etag });
    expect(identity.notModified).not.toBe(true);
    expect(identity.secrets).toHaveLength(2);
    expect(h.findByFolderIds).toHaveBeenCalledTimes(2);
    expect(h.keyStore.hashSet.mock.calls[0][1]).not.toBe(h.keyStore.hashSet.mock.calls[1][1]);
  });

  test("a service-layer cache hit writes the ETag under the same fresh ability key", async () => {
    const h = setup();
    const warm = await h.read();
    const cached = await h.read();
    expect(cached.etag).toBe(warm.etag);
    expect(h.findByFolderIds).toHaveBeenCalledTimes(1);
    expect(h.keyStore.hashSet.mock.calls[0]).toEqual(h.keyStore.hashSet.mock.calls[1]);
    expect(await h.read({ ifNoneMatch: cached.etag })).toMatchObject({ notModified: true });
    expect(h.findProjectPrivileges).toHaveBeenCalledTimes(3);
  });

  test.each<Partial<TGetSecretsDTO>>([
    { viewSecretValue: false },
    { throwOnMissingReadValuePermission: false },
    { keys: ["RETAINED"] },
    { search: "RETAINED" },
    { tagSlugs: ["tag"] },
    { metadataFilter: [{ key: "owner", value: "app" }] },
    { limit: 1 },
    { offset: 1 },
    { excludeRotatedSecrets: true },
    { expandSecretReferences: true },
    { expandPersonalOverrides: true },
    { personalOverridesBehavior: PersonalOverridesBehavior.IncludeAll },
    { secretImportReferencesBehavior: SecretImportReferencesBehavior.Relative }
  ])("response-affecting request parameters cannot reuse an unrelated ETag: %j", async (overrides) => {
    const h = setup();
    const warm = await h.read();
    const changed = await h.read({ ...overrides, ifNoneMatch: warm.etag });
    expect(changed.notModified).not.toBe(true);
    expect(h.keyStore.hashSet.mock.calls[0][1]).not.toBe(h.keyStore.hashSet.mock.calls[1][1]);
  });

  test("transport-only inputs do not fork the semantic ETag key", async () => {
    const h = setup();
    const warm = await h.read();
    const onSecretReferenced = vi.fn();
    expect(
      await h.read({ ifNoneMatch: warm.etag, abortSignal: new AbortController().signal, onSecretReferenced })
    ).toMatchObject({ notModified: true });
    expect(h.findByFolderIds).toHaveBeenCalledTimes(1);
    expect(
      h.cache.has(
        KeyStorePrefixes.ProjectPermissionMarker(PROJECT, ActorType.USER, ACTOR, ActionProjectType.SecretManager)
      )
    ).toBe(true);
  });
});
