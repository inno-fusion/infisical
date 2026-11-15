import { ZodError } from "zod";

// Batch secret APIs have no declared item maximum; allow 10,000 small secrets or 1,000 rich
// records with nested metadata, well above the existing 1,000-entry dashboard filters.
export const MAX_REQUEST_COLLECTION_ENTRIES: number = 10_000;
export const MAX_REQUEST_VALIDATION_NODES: number = 100_000;
export const MAX_REQUEST_VALIDATION_DEPTH: number = 32;

export const MAX_SERIALIZED_VALIDATION_ISSUES: number = 32;
export const MAX_SERIALIZED_VALIDATION_ISSUE_BYTES: number = 16_384;
const MAX_VALIDATION_DETAIL_DEPTH: number = 8;
const MAX_VALIDATION_DETAIL_ENTRIES: number = 16;
const MAX_VALIDATION_DETAIL_STRING_LENGTH: number = 512;
const MAX_VALIDATION_DETAIL_NODES: number = 1024;
const OMITTED_DETAILS = "[Additional validation details omitted]";
const OMITTED_ISSUE = {
  code: "custom",
  path: [],
  message: "Additional validation errors omitted. Correct the listed fields and try again."
};

type TRequestNode = { value: unknown; depth: number };
type TValidationDetail = string | number | boolean | null | TValidationDetail[] | { [key: string]: TValidationDetail };
type TDetailBudget = { takeNode: () => boolean; hasNodes: () => boolean };

const createValidationDetailBudget = (): TDetailBudget => {
  let remainingNodes = MAX_VALIDATION_DETAIL_NODES;
  return {
    takeNode: () => {
      if (remainingNodes <= 0) return false;
      remainingNodes -= 1;
      return true;
    },
    hasNodes: () => remainingNodes > 0
  };
};

const rejectRequestBudget = (message: string): never => {
  throw new ZodError([{ code: "custom", path: [], message, fatal: true }]);
};

export const assertRequestValidationBudget = (data: unknown): void => {
  const pending: TRequestNode[] = [{ value: data, depth: 0 }];
  let nodes = 1;

  while (pending.length) {
    const current = pending.pop() as TRequestNode;
    const { value, depth } = current;
    if (value === null || typeof value !== "object") continue;

    const isArray = Array.isArray(value);
    // Buffers, Dates, and other non-JSON values supplied by parsers remain opaque.
    if (!isArray && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
      continue;

    const keys: string[] = [];
    if (isArray) {
      if (value.length > MAX_REQUEST_COLLECTION_ENTRIES) {
        rejectRequestBudget(
          `Request arrays must contain at most ${MAX_REQUEST_COLLECTION_ENTRIES} items. Split bulk operations into smaller requests.`
        );
      }
    } else {
      for (const key in value) {
        if (Object.hasOwn(value, key)) {
          keys.push(key);
          if (keys.length > MAX_REQUEST_COLLECTION_ENTRIES) {
            rejectRequestBudget(
              `Request objects must contain at most ${MAX_REQUEST_COLLECTION_ENTRIES} properties. Split bulk operations into smaller requests.`
            );
          }
        }
      }
    }

    const entries = isArray ? value.length : keys.length;
    if (entries && depth >= MAX_REQUEST_VALIDATION_DEPTH) {
      rejectRequestBudget(
        `Request nesting must not exceed ${MAX_REQUEST_VALIDATION_DEPTH} levels. Simplify nested input.`
      );
    }
    nodes += entries;
    if (nodes > MAX_REQUEST_VALIDATION_NODES) {
      rejectRequestBudget(
        `Request must contain at most ${MAX_REQUEST_VALIDATION_NODES} total values, including collections. Split bulk operations into smaller requests.`
      );
    }

    for (let index = entries - 1; index >= 0; index -= 1) {
      const child: unknown = isArray ? value[index] : (value as Record<string, unknown>)[keys[index]];
      pending.push({ value: child, depth: depth + 1 });
    }
  }
};

const boundValidationDetail = (value: unknown, budget: TDetailBudget, depth: number): TValidationDetail => {
  if (depth > MAX_VALIDATION_DETAIL_DEPTH || !budget.takeNode()) return OMITTED_DETAILS;

  if (typeof value === "string") {
    return value.length > MAX_VALIDATION_DETAIL_STRING_LENGTH
      ? `${value.slice(0, MAX_VALIDATION_DETAIL_STRING_LENGTH)}${OMITTED_DETAILS}`
      : value;
  }
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value !== "object") return OMITTED_DETAILS;

  // Never read ZodError.message: its getter stringifies the entire unbounded issue tree.
  if (value instanceof ZodError) {
    return { issues: boundValidationDetail(value.issues, budget, depth + 1), name: "ZodError" };
  }
  if (Array.isArray(value)) {
    const result: TValidationDetail[] = [];
    for (let index = 0; index < Math.min(value.length, MAX_VALIDATION_DETAIL_ENTRIES); index += 1) {
      if (!budget.hasNodes()) break;
      result.push(boundValidationDetail(value[index], budget, depth + 1));
    }
    if (result.length < value.length) result.push(OMITTED_DETAILS);
    return result;
  }

  const result = Object.create(null) as Record<string, TValidationDetail>;
  let entries = 0;
  for (const key in value) {
    if (Object.hasOwn(value, key)) {
      if (entries >= MAX_VALIDATION_DETAIL_ENTRIES || !budget.hasNodes()) {
        result.validationDetailsOmitted = OMITTED_DETAILS;
        break;
      }
      const detail = (value as Record<string, unknown>)[key];
      if (typeof detail !== "function" && detail !== undefined) {
        if (key.length > MAX_VALIDATION_DETAIL_STRING_LENGTH) {
          result.validationDetailsOmitted = OMITTED_DETAILS;
        } else {
          result[key] = boundValidationDetail(detail, budget, depth + 1);
        }
      }
      entries += 1;
    }
  }
  return result;
};

export const getBoundedValidationIssues = (error: ZodError): TValidationDetail[] => {
  const issues: TValidationDetail[] = [];
  const budget = createValidationDetailBudget();
  // Reserve space for an explicit truncation issue, including its comma and the list brackets.
  let remainingBytes = MAX_SERIALIZED_VALIDATION_ISSUE_BYTES - Buffer.byteLength(JSON.stringify(OMITTED_ISSUE)) - 3;
  let omitted = false;

  for (let index = 0; index < error.issues.length; index += 1) {
    if (issues.length >= MAX_SERIALIZED_VALIDATION_ISSUES - 1 || !budget.hasNodes()) {
      omitted = true;
      break;
    }
    const issue = boundValidationDetail(error.issues[index], budget, 0);
    const bytes = Buffer.byteLength(JSON.stringify(issue)) + 1;
    if (bytes > remainingBytes) {
      omitted = true;
      break;
    }
    remainingBytes -= bytes;
    issues.push(issue);
  }

  if (omitted) issues.push(OMITTED_ISSUE);
  return issues;
};
