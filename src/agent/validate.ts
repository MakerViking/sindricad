// i18n-ignore-file every message here is read by an agent over MCP, never shown in the UI
/**
 * The JSON Schema subset the agent tools are written in, and the one place a
 * tool call is checked against its schema before anything runs.
 *
 * Hand-rolled rather than a dependency: the subset is small (type, enum,
 * const, required, properties with additionalProperties:false, items,
 * min/max, length, pattern, and oneOf on a discriminator), and the point is
 * the ERROR, not the verdict. A model repairs a call it can point at, so every
 * failure names the JSON path and what would have been accepted there. The
 * August run's worst defects were keys that were silently ignored; this
 * refuses every key a schema does not list.
 */

export interface JsonSchema {
  type?: JsonType | JsonType[];
  description?: string;
  enum?: readonly (string | number | boolean)[];
  const?: string | number | boolean;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  /** Only `false` is honoured (and is what every object here says): a key
   *  the schema does not list is refused, never ignored. */
  additionalProperties?: boolean;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  /** Alternatives. When every branch pins the same property with `const`
   *  (`op`, `type`, `by`), that property picks the branch, so the error is
   *  about the branch the caller meant rather than "matched nothing". */
  oneOf?: JsonSchema[];
}

type JsonType = "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";

export interface SchemaError {
  /** JSON path of the offending value: `ops[3].feature.radius`. */
  path: string;
  message: string;
}

const join = (path: string, key: string | number) =>
  typeof key === "number" ? `${path}[${key}]` : path ? `${path}.${key}` : key;

const where = (path: string) => path || "the arguments";

function typeOf(v: unknown): JsonType {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v as JsonType;
}

function typeMatches(want: JsonType, v: unknown): boolean {
  const got = typeOf(v);
  if (want === "number") return got === "number" || got === "integer";
  return got === want;
}

/** The property every branch of a oneOf pins with `const`, if there is one. */
function discriminator(branches: JsonSchema[]): string | null {
  const first = branches[0]?.properties;
  if (!first) return null;
  for (const key of Object.keys(first)) {
    const tags = branches.map((b) => b.properties?.[key]?.const);
    if (tags.every((t) => t !== undefined) && new Set(tags).size === tags.length) return key;
  }
  return null;
}

function allowedValues(s: JsonSchema | undefined): (string | number | boolean)[] {
  return s?.const === undefined ? [] : [s.const];
}

/** The first way `value` breaks `schema`, or null when it conforms. */
export function validate(schema: JsonSchema, value: unknown, path = ""): SchemaError | null {
  if (value === undefined) return { path: where(path), message: "is missing" };

  if (schema.oneOf) {
    const key = discriminator(schema.oneOf);
    if (key && value && typeof value === "object" && !Array.isArray(value)) {
      const tag = (value as Record<string, unknown>)[key];
      const branch = schema.oneOf.find((b) => allowedValues(b.properties?.[key]).includes(tag as string));
      if (!branch) {
        const all = schema.oneOf.flatMap((b) => allowedValues(b.properties?.[key]));
        return {
          path: join(path, key),
          message: `${tag === undefined ? "is missing" : `${JSON.stringify(tag)} is not allowed`}; one of ${all.map((a) => JSON.stringify(a)).join(", ")}`,
        };
      }
      return validate(branch, value, path);
    }
    for (const b of schema.oneOf) if (!validate(b, value, path)) return null;
    return { path: where(path), message: "matches none of the allowed forms (call sindri_schema for them)" };
  }

  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(t, value))) {
      return { path: where(path), message: `must be ${types.join(" or ")}, got ${typeOf(value)}` };
    }
  }
  if (schema.const !== undefined && value !== schema.const) {
    return { path: where(path), message: `must be ${JSON.stringify(schema.const)}` };
  }
  if (schema.enum && !schema.enum.includes(value as string)) {
    return { path: where(path), message: `${JSON.stringify(value)} is not allowed; one of ${schema.enum.map((e) => JSON.stringify(e)).join(", ")}` };
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) return { path: where(path), message: "must be a finite number" };
    if (schema.minimum !== undefined && value < schema.minimum) return { path: where(path), message: `must be at least ${schema.minimum}` };
    if (schema.maximum !== undefined && value > schema.maximum) return { path: where(path), message: `must be at most ${schema.maximum}` };
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      return { path: where(path), message: schema.minLength === 1 ? "must not be empty" : `must be at least ${schema.minLength} characters` };
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return { path: where(path), message: `must be at most ${schema.maxLength} characters` };
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) return { path: where(path), message: `must match ${schema.pattern}` };
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) return { path: where(path), message: `needs at least ${schema.minItems} item${schema.minItems === 1 ? "" : "s"}` };
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return { path: where(path), message: `takes at most ${schema.maxItems} items` };
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        const e = validate(schema.items, value[i], join(path, i));
        if (e) return e;
      }
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (obj[key] === undefined) return { path: join(path, key), message: "is missing" };
    }
    if (schema.properties) {
      for (const [key, v] of Object.entries(obj)) {
        const sub = schema.properties[key];
        if (!sub) {
          if (schema.additionalProperties === false) {
            const known = Object.keys(schema.properties);
            return { path: join(path, key), message: `is not a field here; the fields are ${known.join(", ") || "(none)"}` };
          }
          continue;
        }
        const e = validate(sub, v, join(path, key));
        if (e) return e;
      }
    } else if (schema.additionalProperties === false && Object.keys(obj).length) {
      return { path: join(path, Object.keys(obj)[0]!), message: "is not a field here; this takes no fields" };
    }
  }
  return null;
}
