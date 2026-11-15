import Fastify from "fastify";
import { describe, expect, test, vi } from "vitest";
import { z } from "zod";

import { fastJsonSerializerCompiler, serializerCompiler, validatorCompiler, ZodTypeProvider } from "./fastify-zod";

const responseSchema = z.object({
  secrets: z
    .object({
      id: z.string(),
      secretValue: z.string(),
      reminderNote: z.string().nullable().optional(),
      skipMultilineEncoding: z.boolean().default(false).nullable().optional(),
      createdAt: z.date(),
      tags: z.object({ id: z.string(), slug: z.string() }).array().optional()
    })
    .array(),
  imports: z.object({ secretPath: z.string() }).array().optional()
});

const handlerData = {
  secrets: [
    {
      id: "a",
      secretValue: "v1",
      reminderNote: null,
      createdAt: new Date("2026-10-30T13:00:00.000Z"),
      tags: [{ id: "t1", slug: "prod", color: "#fff" }],
      encryptedValue: Buffer.from("must not leak"),
      userId: "u1"
    },
    { id: "b", secretValue: "v2", skipMultilineEncoding: true, createdAt: new Date("2026-10-30T13:01:00.000Z") }
  ],
  imports: [],
  internalFlag: true
};

const buildServer = () => {
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.get("/zod", { schema: { response: { 200: responseSchema } } }, async () => handlerData as never);
  app.get(
    "/fast",
    { serializerCompiler: fastJsonSerializerCompiler, schema: { response: { 200: responseSchema } } },
    async () => handlerData as never
  );
  app.get(
    "/fast-not-found",
    {
      serializerCompiler: fastJsonSerializerCompiler,
      schema: { response: { 200: responseSchema, 404: z.object({ message: z.string() }) } }
    },
    async (_, reply) => reply.code(404).send({ message: "not found", stack: "internal" } as never)
  );
  return app;
};

type TBody = { secrets: { tags?: unknown[]; createdAt: string }[] };

describe("fastJsonSerializerCompiler", () => {
  test("produces the same body as the zod serializer, dropping fields the schema does not list", async () => {
    const app = buildServer();
    const [zodRes, fastRes] = await Promise.all([app.inject("/zod"), app.inject("/fast")]);

    expect(fastRes.statusCode).toBe(200);
    expect(fastRes.json()).toEqual(zodRes.json());
    expect(fastRes.body).not.toContain("must not leak");
    expect(fastRes.body).not.toContain("internalFlag");
    const [firstSecret] = fastRes.json<TBody>().secrets;
    expect(firstSecret.tags).toEqual([{ id: "t1", slug: "prod" }]);
    expect(firstSecret.createdAt).toBe("2026-10-30T13:00:00.000Z");
  });

  test("leaves non-2xx responses on the zod serializer", async () => {
    const app = buildServer();
    const res = await app.inject("/fast-not-found");

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ message: "not found" });
  });
});

const compileRequest = (schema: z.ZodTypeAny) =>
  validatorCompiler({ schema: schema as z.ZodAny, method: "POST", url: "/budget", httpPart: "body" }) as (
    data: unknown
  ) => { value?: unknown; error?: unknown };

describe("validatorCompiler request resource budget", () => {
  test("rejects oversized arrays before parsing any element, even with a Zod max", () => {
    const parseElement = vi.fn((value: unknown) => value);
    const validate = compileRequest(z.array(z.preprocess(parseElement, z.string())).max(10_000));
    const result = validate(Array.from({ length: 10_001 }, () => "valid"));

    expect(parseElement).not.toHaveBeenCalled();
    expect(result.error).toBeInstanceOf(z.ZodError);
    expect((result.error as z.ZodError).issues).toHaveLength(1);
    expect((result.error as z.ZodError).issues[0].message).toContain("10000");
  });

  test("rejects oversized records before parsing any property", () => {
    const parseElement = vi.fn((value: unknown) => value);
    const validate = compileRequest(z.record(z.preprocess(parseElement, z.string())));
    const result = validate(Object.fromEntries(Array.from({ length: 10_001 }, (_, index) => [`key${index}`, "valid"])));

    expect(parseElement).not.toHaveBeenCalled();
    expect(result.error).toBeInstanceOf(z.ZodError);
  });

  test("rejects deeply nested data before invoking the schema, including unknown properties", () => {
    const parseElement = vi.fn((value: unknown) => value);
    let nested: unknown = "valid";
    for (let index = 0; index < 34; index += 1) nested = { child: nested };
    const validate = compileRequest(z.object({ items: z.array(z.preprocess(parseElement, z.string())) }));
    const result = validate({ items: ["valid"], ignored: nested });

    expect(parseElement).not.toHaveBeenCalled();
    expect(result.error).toBeInstanceOf(z.ZodError);
    expect((result.error as z.ZodError).issues[0].message).toContain("32");
  });

  test("rejects aggregate nested nodes even when every collection is under its own limit", () => {
    const parseElement = vi.fn((value: unknown) => value);
    const validate = compileRequest(z.array(z.array(z.preprocess(parseElement, z.string()))));
    const result = validate(Array.from({ length: 100 }, () => Array.from({ length: 1000 }, () => "valid")));

    expect(parseElement).not.toHaveBeenCalled();
    expect(result.error).toBeInstanceOf(z.ZodError);
    expect((result.error as z.ZodError).issues[0].message).toContain("100000");
  });

  test("accepts a 10000-secret batch without dropping entries or changing schema transforms", () => {
    const parseElement = vi.fn((value: unknown) => value);
    const secretSchema = z.preprocess(
      parseElement,
      z.object({ secretKey: z.string().trim(), secretValue: z.string(), secretComment: z.string().default("") })
    );
    const secrets = Array.from({ length: 10_000 }, (_, index) => ({
      secretKey: ` key${index} `,
      secretValue: "value"
    }));
    const result = compileRequest(z.object({ secrets: z.array(secretSchema) }))({ secrets, ignored: true });

    expect(result.error).toBeUndefined();
    expect(parseElement).toHaveBeenCalledTimes(10_000);
    expect(result.value).toEqual({
      secrets: secrets.map((secret) => ({ ...secret, secretKey: secret.secretKey.trim(), secretComment: "" }))
    });
  });

  test("accepts 1000 rich bulk items with nested metadata and tags", () => {
    const secret = {
      secretKey: "key",
      secretValue: "value",
      secretComment: "comment",
      skipMultilineEncoding: true,
      metadata: { owner: "team" },
      secretMetadata: [{ key: "owner", value: "team", isEncrypted: false }],
      tagIds: ["tag-a", "tag-b"]
    };
    const data = { secrets: Array.from({ length: 1000 }, () => secret) };
    const schema = z.object({
      secrets: z.array(
        z.object({
          secretKey: z.string(),
          secretValue: z.string(),
          secretComment: z.string(),
          skipMultilineEncoding: z.boolean(),
          metadata: z.record(z.string()),
          secretMetadata: z.array(z.object({ key: z.string(), value: z.string(), isEncrypted: z.boolean() })),
          tagIds: z.array(z.string())
        })
      )
    });

    expect(compileRequest(schema)(data)).toEqual({ value: data });
  });

  test("preserves ordinary Zod error codes, messages, and paths", () => {
    const schema = z.object({ count: z.coerce.number().int().min(1), method: z.enum(["first", "second"]) });
    const data = { count: "0", method: "invalid" };
    const control = schema.safeParse(data);
    const result = compileRequest(schema)(data);

    expect(control.success).toBe(false);
    if (!control.success) expect((result.error as z.ZodError).issues).toEqual(control.error.issues);
  });
});
