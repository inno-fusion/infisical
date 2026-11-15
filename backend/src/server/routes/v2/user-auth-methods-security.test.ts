import Fastify from "fastify";
import { afterEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";

import { ForbiddenRequestError, UnauthorizedError } from "@app/lib/errors";
import { validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";
import { AuthMethod, AuthMode } from "@app/services/auth/auth-type";

import { registerUserRouter } from "./user-router";

const URL = "/api/v2/users/me/auth-methods";

const buildServer = async () => {
  const updateAuthMethods = vi.fn(async () => ({ id: "fixture-user" }));
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(() => JSON.stringify);
  app.decorate("services", { user: { updateAuthMethods } } as never);
  // This isolates route hook ordering; actual credential verification is exercised in the image smoke.
  app.addHook("onRequest", async (req) => {
    const mode = req.headers["x-fixture-auth-mode"];
    if (mode) Object.assign(req, { auth: { authMode: mode }, permission: { id: "fixture-user" } });
  });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof UnauthorizedError) return reply.code(401).send({ error: "Unauthorized" });
    if (error instanceof ForbiddenRequestError) return reply.code(403).send({ error: "Forbidden" });
    if (error instanceof z.ZodError) return reply.code(422).send({ message: error.issues });
    return reply.send(error);
  });
  await app.register(registerUserRouter as never, { prefix: "/api/v2/users" });
  await app.ready();
  return { app, updateAuthMethods };
};

describe("auth-method validation security", () => {
  afterEach(() => vi.restoreAllMocks());

  test.each([{ authMethods: [1] }, { authMethods: Array(20000).fill(1) }, "{malformed-json"])(
    "rejects anonymous input before JSON or schema validation",
    async (payload) => {
      const { app, updateAuthMethods } = await buildServer();
      const parse = vi.spyOn(z.ZodNativeEnum.prototype, "_parse");
      try {
        const result = await app.inject({
          method: "PUT",
          url: URL,
          payload,
          headers: { "content-type": "application/json" }
        });
        expect(result.statusCode).toBe(401);
        expect(parse).not.toHaveBeenCalled();
        expect(updateAuthMethods).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    }
  );

  test("rejects oversized authenticated collections before parsing any elements", async () => {
    const { app, updateAuthMethods } = await buildServer();
    const parse = vi.spyOn(z.ZodNativeEnum.prototype, "_parse");
    try {
      const result = await app.inject({
        method: "PUT",
        url: URL,
        headers: { "x-fixture-auth-mode": AuthMode.JWT },
        payload: { authMethods: Array(100).fill(1) }
      });
      expect(result.statusCode).toBe(422);
      expect(parse).not.toHaveBeenCalled();
      expect(Buffer.byteLength(result.payload)).toBeLessThan(2048);
      expect(updateAuthMethods).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  test.each([AuthMode.JWT, AuthMode.API_KEY])("preserves valid %s updates without organization scope", async (mode) => {
    const { app, updateAuthMethods } = await buildServer();
    try {
      const result = await app.inject({
        method: "PUT",
        url: URL,
        headers: { "x-fixture-auth-mode": mode },
        payload: { authMethods: [AuthMethod.EMAIL, AuthMethod.GITHUB] }
      });
      expect(result.statusCode).toBe(200);
      expect(updateAuthMethods).toHaveBeenCalledExactlyOnceWith("fixture-user", [AuthMethod.EMAIL, AuthMethod.GITHUB]);
    } finally {
      await app.close();
    }
  });

  test("retains delegated OAuth denial without service writes", async () => {
    const { app, updateAuthMethods } = await buildServer();
    try {
      const result = await app.inject({
        method: "PUT",
        url: URL,
        headers: { "x-fixture-auth-mode": AuthMode.OAUTH },
        payload: { authMethods: [AuthMethod.EMAIL] }
      });
      expect(result.statusCode).toBe(403);
      expect(updateAuthMethods).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
