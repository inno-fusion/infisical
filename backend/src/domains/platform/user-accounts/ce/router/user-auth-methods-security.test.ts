import Fastify from "fastify";
import { afterEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";

import { AuthMethod, AuthMode } from "@app/lib/auth/actor-types";
import { ForbiddenRequestError, UnauthorizedError } from "@app/lib/errors";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { registerUserV2Router } from "./user-router";

const URL = "/api/v2/users/me/auth-methods";

const buildServer = async () => {
  const changeAuthMethods = vi.fn(async () => ({
    toJSON: () => ({
      id: "11111111-1111-4111-8111-111111111111",
      username: "fixture",
      email: "fixture@example.com",
      isEmailVerified: true,
      firstName: "Fixture",
      lastName: "User",
      authMethods: []
    })
  }));
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  // This isolates route hook ordering; actual credential verification is exercised in the image smoke.
  app.addHook("onRequest", async (req) => {
    const mode = req.headers["x-fixture-auth-mode"];
    if (mode) Object.assign(req, { auth: { authMode: mode }, actor: { id: "11111111-1111-4111-8111-111111111111" } });
  });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof UnauthorizedError) return reply.code(401).send({ error: "Unauthorized" });
    if (error instanceof ForbiddenRequestError) return reply.code(403).send({ error: "Forbidden" });
    if (error instanceof z.ZodError) return reply.code(422).send({ message: error.issues });
    return reply.send(error);
  });
  await app.register(registerUserV2Router as never, {
    prefix: "/api/v2/users",
    userService: { changeAuthMethods },
    accountDeletionService: {},
    emailChangeService: {},
    signupService: {}
  });
  await app.ready();
  return { app, changeAuthMethods };
};

describe("auth-method validation security", () => {
  afterEach(() => vi.restoreAllMocks());

  test.each([{ authMethods: [1] }, { authMethods: Array(20000).fill(1) }, "{malformed-json"])(
    "rejects anonymous input before JSON or schema validation",
    async (payload) => {
      const { app, changeAuthMethods } = await buildServer();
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
        expect(changeAuthMethods).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    }
  );

  test("rejects oversized authenticated collections before parsing any elements", async () => {
    const { app, changeAuthMethods } = await buildServer();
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
      expect(changeAuthMethods).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  test.each([AuthMode.JWT, AuthMode.API_KEY])("preserves valid %s updates without organization scope", async (mode) => {
    const { app, changeAuthMethods } = await buildServer();
    try {
      const result = await app.inject({
        method: "PUT",
        url: URL,
        headers: { "x-fixture-auth-mode": mode },
        payload: { authMethods: [AuthMethod.EMAIL, AuthMethod.GITHUB] }
      });
      expect(result.statusCode).toBe(200);
      expect(changeAuthMethods).toHaveBeenCalledExactlyOnceWith({
        userId: "11111111-1111-4111-8111-111111111111",
        authMethods: [AuthMethod.EMAIL, AuthMethod.GITHUB]
      });
    } finally {
      await app.close();
    }
  });

  test("retains delegated OAuth denial without service writes", async () => {
    const { app, changeAuthMethods } = await buildServer();
    try {
      const result = await app.inject({
        method: "PUT",
        url: URL,
        headers: { "x-fixture-auth-mode": AuthMode.OAUTH },
        payload: { authMethods: [AuthMethod.EMAIL] }
      });
      expect(result.statusCode).toBe(403);
      expect(changeAuthMethods).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
