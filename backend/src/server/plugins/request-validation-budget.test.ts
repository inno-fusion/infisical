import Fastify from "fastify";
import { describe, expect, test, vi } from "vitest";
import { z } from "zod";

import { fastifyErrHandler } from "./error-handler";
import { validatorCompiler, ZodTypeProvider } from "./fastify-zod";
import {
  assertRequestValidationBudget,
  getBoundedValidationIssues,
  MAX_REQUEST_COLLECTION_ENTRIES,
  MAX_REQUEST_VALIDATION_DEPTH,
  MAX_REQUEST_VALIDATION_NODES,
  MAX_SERIALIZED_VALIDATION_ISSUE_BYTES,
  MAX_SERIALIZED_VALIDATION_ISSUES
} from "./request-validation-budget";

vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false }) }));
vi.mock("@app/lib/telemetry/metrics", () => ({
  highCardinalityMeter: () => ({ createHistogram: vi.fn(), createCounter: vi.fn() })
}));

const buildValidationServer = async () => {
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  const warn = vi.fn();
  app.setValidatorCompiler(validatorCompiler);
  app.addHook("onRequest", async (req) => {
    req.log.warn = warn;
  });
  await app.register(fastifyErrHandler);
  return { app, warn };
};

type TValidationResponse = { statusCode: number; error: string; message: z.ZodIssue[] };

describe("request validation budget boundaries", () => {
  test("accepts the exact collection limit for arrays and records", () => {
    expect(() =>
      assertRequestValidationBudget(Array.from({ length: MAX_REQUEST_COLLECTION_ENTRIES }, () => null))
    ).not.toThrow();
    expect(() =>
      assertRequestValidationBudget(
        Object.fromEntries(Array.from({ length: MAX_REQUEST_COLLECTION_ENTRIES }, (_, index) => [`key${index}`, null]))
      )
    ).not.toThrow();
  });

  test("counts root, collections, and scalar values against the exact aggregate node limit", () => {
    const data: unknown[][] = Array.from({ length: 10 }, () =>
      Array.from({ length: (MAX_REQUEST_VALIDATION_NODES - 20) / 10 }, () => null)
    );
    data.push(Array.from({ length: 8 }, () => null));

    expect(() => assertRequestValidationBudget(data)).not.toThrow();
    data[10].push(null);
    expect(() => assertRequestValidationBudget(data)).toThrow("100000 total values");
  });

  test("accepts the depth boundary and rejects one additional level without recursion", () => {
    let data: unknown = null;
    for (let depth = 0; depth < MAX_REQUEST_VALIDATION_DEPTH; depth += 1) data = { child: data };

    expect(() => assertRequestValidationBudget(data)).not.toThrow();
    expect(() => assertRequestValidationBudget({ child: data })).toThrow("32 levels");
  });

  test("handles cyclic input with a bounded validation failure instead of overflowing the stack", () => {
    const data: Record<string, unknown> = {};
    data.child = data;

    expect(() => assertRequestValidationBudget(data)).toThrow(z.ZodError);
  });

  test("leaves parser-owned binary and date values opaque", () => {
    expect(() => assertRequestValidationBudget({ file: Buffer.alloc(20_000), date: new Date() })).not.toThrow();
  });
});

describe("bounded request validation errors", () => {
  test("caps UTF-8 serialized bytes even with escaped strings and wide issue details", () => {
    const error = new z.ZodError(
      Array.from({ length: 100 }, () => ({
        code: "invalid_enum_value",
        path: Array.from({ length: 100 }, () => "\u0000".repeat(1000)),
        options: Array.from({ length: 100 }, () => "\u0000".repeat(1000)),
        received: "\u0000".repeat(1000),
        message: "\u0000".repeat(1000)
      }))
    );
    const issues = getBoundedValidationIssues(error);

    expect(issues.length).toBeLessThanOrEqual(MAX_SERIALIZED_VALIDATION_ISSUES);
    expect(Buffer.byteLength(JSON.stringify(issues))).toBeLessThanOrEqual(MAX_SERIALIZED_VALIDATION_ISSUE_BYTES);
    expect(JSON.stringify(issues)).toContain("omitted");
  });

  test("does not mutate original issues or serialize unbounded custom params", () => {
    const params: Record<string, unknown> = { value: "sensitive".repeat(1000) };
    params.cycle = params;
    const error = new z.ZodError([{ code: "custom", path: [], message: "Invalid input", params }]);
    const result = getBoundedValidationIssues(error);

    expect(() => JSON.stringify(result)).not.toThrow();
    expect(JSON.stringify(result)).not.toContain("sensitive".repeat(100));
    expect(error.issues[0]).toEqual({ code: "custom", path: [], message: "Invalid input", params });
  });

  test("rejects oversized requests with a single bounded 422 issue before the handler", async () => {
    const { app } = await buildValidationServer();
    const parseElement = vi.fn((value: unknown) => value);
    const handler = vi.fn(async () => ({ ok: true }));
    app.post("/oversized", { schema: { body: z.array(z.preprocess(parseElement, z.string())) } }, handler);

    try {
      const response = await app.inject({
        method: "POST",
        url: "/oversized",
        payload: Array.from({ length: MAX_REQUEST_COLLECTION_ENTRIES + 1 }, () => "valid")
      });

      expect(response.statusCode).toBe(422);
      expect(response.json<TValidationResponse>().message).toHaveLength(1);
      expect(Buffer.byteLength(response.body)).toBeLessThan(1000);
      expect(parseElement.mock.calls.length).toBe(0);
      expect(handler).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  test("returns 422 and bounded issue/log output for a supported-size invalid enum array", async () => {
    const { app, warn } = await buildValidationServer();
    const handler = vi.fn(async () => ({ ok: true }));
    app.post("/invalid", { schema: { body: z.array(z.enum(["accepted", "other"])) } }, handler);

    try {
      const response = await app.inject({
        method: "POST",
        url: "/invalid",
        payload: Array.from({ length: 1000 }, () => 0)
      });

      expect(response.statusCode).toBe(422);
      expect(response.json<TValidationResponse>().error).toBe("ValidationFailure");
      expect(response.json<TValidationResponse>().message.length).toBeLessThanOrEqual(32);
      expect(Buffer.byteLength(response.body)).toBeLessThan(17_000);
      expect(Buffer.byteLength(JSON.stringify(warn.mock.calls))).toBeLessThan(17_000);
      expect(handler).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  test("does not read the unbounded Zod message getter before logging or replying", async () => {
    const { app, warn } = await buildValidationServer();
    const error = new z.ZodError([{ code: "custom", path: ["field"], message: "Invalid field" }]);
    const message = vi.fn(() => "unbounded message");
    Object.defineProperty(error, "message", { get: message });
    app.get("/message", async () => {
      throw error;
    });

    try {
      const response = await app.inject("/message");

      expect(response.statusCode).toBe(422);
      expect(message).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledOnce();
      expect(JSON.stringify(warn.mock.calls)).not.toContain("unbounded message");
    } finally {
      await app.close();
    }
  });

  test("bounds nested union errors, enum options, received values, paths, and messages", async () => {
    const { app, warn } = await buildValidationServer();
    const leaf = new z.ZodError([
      {
        code: "invalid_enum_value",
        options: Array.from({ length: 1000 }, (_, index) => `option${index}`),
        received: "received".repeat(10_000),
        path: ["field".repeat(2000)],
        message: "invalid".repeat(10_000)
      }
    ]);
    let nested = leaf;
    for (let depth = 0; depth < 12; depth += 1) {
      nested = new z.ZodError([{ code: "invalid_union", path: [], message: "Invalid input", unionErrors: [nested] }]);
    }
    const error = new z.ZodError([
      { code: "invalid_union", path: [], message: "Invalid input", unionErrors: [leaf, nested] }
    ]);
    app.get("/nested", async () => {
      throw error;
    });

    try {
      const response = await app.inject("/nested");

      expect(response.statusCode).toBe(422);
      expect(Buffer.byteLength(response.body)).toBeLessThan(17_000);
      expect(Buffer.byteLength(JSON.stringify(warn.mock.calls))).toBeLessThan(17_000);
      expect(response.body).not.toContain("received".repeat(100));
      expect(response.body).not.toContain("option999");
      expect(response.body).toContain("omitted");
    } finally {
      await app.close();
    }
  });

  test("preserves the existing envelope and ordinary nested issue shape", async () => {
    const { app } = await buildValidationServer();
    const schema = z.object({ value: z.union([z.string(), z.number()]), method: z.enum(["first", "second"]) });
    const data = { value: false, method: "wrong" };
    const control = schema.safeParse(data);
    app.post("/normal", { schema: { body: schema } }, async () => ({ ok: true }));

    try {
      const response = await app.inject({ method: "POST", url: "/normal", payload: data });

      expect(response.statusCode).toBe(422);
      expect(control.success).toBe(false);
      if (!control.success) {
        expect(response.json<TValidationResponse>()).toEqual({
          reqId: expect.any(String) as unknown,
          statusCode: 422,
          error: "ValidationFailure",
          message: JSON.parse(JSON.stringify(control.error.issues)) as unknown
        });
      }
    } finally {
      await app.close();
    }
  });
});
