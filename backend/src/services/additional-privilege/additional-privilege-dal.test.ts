import knex from "knex";
import { describe, expect, test, vi } from "vitest";

import { TDbClient } from "@app/db";
import { ActorType } from "@app/services/auth/auth-type";

import { additionalPrivilegeDALFactory } from "./additional-privilege-dal";

const createHarness = () => {
  const db = knex({ client: "pg" });
  const replicaNode = vi.fn(() => db);
  Object.assign(db, { replicaNode });
  vi.spyOn(db.client, "acquireConnection").mockResolvedValue({});
  vi.spyOn(db.client, "releaseConnection").mockResolvedValue(undefined);
  const query = vi.spyOn(db.client, "query").mockImplementation(async (_connection, statement) => ({
    ...(statement as object),
    response: { rows: [], command: "SELECT" }
  }));
  return { db, replicaNode, query, dal: additionalPrivilegeDALFactory(db as TDbClient) };
};

describe("live project additional privileges", () => {
  test.each([
    [ActorType.USER, "actorUserId", "actorIdentityId"],
    [ActorType.IDENTITY, "actorIdentityId", "actorUserId"]
  ] as const)(
    "%s reads only this actor's non-folder project grants from the primary",
    async (actorType, column, otherColumn) => {
      const h = createHarness();
      try {
        expect(await h.dal.findProjectPrivileges({ projectId: "project", actorId: "actor", actorType })).toEqual([]);
        const statement = h.query.mock.calls[0][1] as { sql: string; bindings: unknown[] };
        expect(statement.sql).toContain('from "additional_privileges"');
        expect(statement.sql).toContain('"projectId" = ?');
        expect(statement.sql).toContain(`"${column}" = ?`);
        expect(statement.sql).not.toContain(`"${otherColumn}"`);
        expect(statement.sql).toContain('"folderId" is null');
        expect(statement.bindings).toEqual(["project", "actor"]);
        expect(h.replicaNode).not.toHaveBeenCalled();
      } finally {
        await h.db.destroy();
      }
    }
  );

  test("database errors reject instead of authorizing from stale data", async () => {
    const h = createHarness();
    h.query.mockRejectedValueOnce(new Error("primary unavailable"));
    try {
      await expect(
        h.dal.findProjectPrivileges({ projectId: "project", actorId: "actor", actorType: ActorType.USER })
      ).rejects.toThrow();
      expect(h.replicaNode).not.toHaveBeenCalled();
    } finally {
      await h.db.destroy();
    }
  });
});
