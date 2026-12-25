import { inputRecord, key, NativeRequestError } from "./plan.js";

export interface ToolReference {
  /** Stable tool identifier within the authenticated tenant. */
  id: string;
  /** Immutable version selected by the workflow. */
  version: string;
}

export interface ToolRunner {
  /** Checks access to the pinned tool and returns its published schema. */
  resolve(reference: ToolReference): Promise<unknown>;
  /** Invokes the same authorized release with the declared input fields. */
  call(reference: ToolReference, inputs: Record<string, unknown>): Promise<unknown>;
}

const versionComponent = "(?:0|[1-9][0-9]{0,5})";
const versionPattern = `${versionComponent}\\.${versionComponent}\\.${versionComponent}`;
const toolIdPattern = "[a-z0-9][a-z0-9._-]{0,47}";
const identityPatterns = {
  id: new RegExp(`^${toolIdPattern}$`, "u"),
  version: new RegExp(`^${versionPattern}$`, "u"),
};
const toolReferencePattern = new RegExp(
  `^library\\.(${toolIdPattern})\\.v(${versionPattern})$`,
  "u",
);

export const toolId = (value: unknown) => {
  if (typeof value !== "string" || !identityPatterns.id.test(value))
    throw new NativeRequestError(400, "Invalid ANPA library tool ID.");
  return value;
};

export const toolVersion = (value: unknown) => {
  if (typeof value !== "string" || !identityPatterns.version.test(value))
    throw new NativeRequestError(400, "Invalid ANPA library tool version.");
  return value;
};

export const toolIdentity = (value: unknown): ToolReference => {
  const identity = inputRecord(value);
  return { id: toolId(identity.id), version: toolVersion(identity.version) };
};

export const toolReference = (name: string): ToolReference | undefined => {
  if (!name.startsWith("library.")) return;
  const match = toolReferencePattern.exec(name);
  if (!match?.[1] || !match[2]) throw new Error("Invalid ANPA library tool reference.");
  return { id: match[1], version: match[2] };
};

const fieldPrimitives = [
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
  "null",
] as const;
export type ToolFieldPrimitive = (typeof fieldPrimitives)[number];
export type ToolFieldSchema = {
  type?: ToolFieldPrimitive | readonly ToolFieldPrimitive[];
  items?: ToolFieldType;
  properties?: Record<string, ToolFieldType>;
  required?: readonly string[];
  additionalProperties?: boolean | ToolFieldType;
  enum?: readonly unknown[];
  nullable?: boolean;
};
export type ToolFieldType = ToolFieldPrimitive | readonly ToolFieldPrimitive[] | ToolFieldSchema;

const fieldDepthLimit = 4;
const schemaKeys = [
  "type",
  "items",
  "properties",
  "required",
  "additionalProperties",
  "enum",
  "nullable",
] as const;
const invalidFieldType = () => new NativeRequestError(400, "Invalid ANPA library tool field type.");

const isPrimitive = (value: unknown): value is ToolFieldPrimitive =>
  fieldPrimitives.some((primitive) => primitive === value);

const isUnionType = (value: ToolFieldType): value is readonly ToolFieldPrimitive[] =>
  Array.isArray(value);

const decodeUnion = (value: unknown): ToolFieldPrimitive[] => {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) throw invalidFieldType();
  const decoded = value.map((entry) => {
    if (!isPrimitive(entry)) throw invalidFieldType();
    return entry;
  });
  if (new Set(decoded).size !== decoded.length) throw invalidFieldType();
  return decoded;
};

export const decodeFieldType = (value: unknown, depth = 0): ToolFieldType => {
  if (depth > fieldDepthLimit) throw invalidFieldType();
  if (isPrimitive(value)) return value;
  if (Array.isArray(value)) return decodeUnion(value);
  const schema = inputRecord(value);
  const names = Object.keys(schema);
  if (names.length === 0 || names.some((name) => !schemaKeys.some((allowed) => allowed === name)))
    throw invalidFieldType();
  const decoded: {
    type?: ToolFieldPrimitive | ToolFieldPrimitive[];
    items?: ToolFieldType;
    properties?: Record<string, ToolFieldType>;
    required?: string[];
    additionalProperties?: boolean | ToolFieldType;
    enum?: unknown[];
    nullable?: boolean;
  } = {};
  if (schema.type !== undefined) {
    if (Array.isArray(schema.type)) decoded.type = decodeUnion(schema.type);
    else if (isPrimitive(schema.type)) decoded.type = schema.type;
    else throw invalidFieldType();
  }
  if (schema.items !== undefined) decoded.items = decodeFieldType(schema.items, depth + 1);
  if (schema.properties !== undefined) {
    const properties = Object.entries(inputRecord(schema.properties));
    if (properties.length > 12) throw invalidFieldType();
    decoded.properties = Object.fromEntries(
      properties.map(([name, field]) => [key(name), decodeFieldType(field, depth + 1)]),
    );
  }
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required) || schema.required.length > 12) throw invalidFieldType();
    decoded.required = schema.required.map((name) => key(name));
    if (new Set(decoded.required).size !== decoded.required.length) throw invalidFieldType();
  }
  if (schema.additionalProperties !== undefined) {
    if (typeof schema.additionalProperties === "boolean")
      decoded.additionalProperties = schema.additionalProperties;
    else decoded.additionalProperties = decodeFieldType(schema.additionalProperties, depth + 1);
  }
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0 || schema.enum.length > 12)
      throw invalidFieldType();
    decoded.enum = schema.enum.map((entry) => {
      if (
        entry !== null &&
        typeof entry !== "string" &&
        typeof entry !== "number" &&
        typeof entry !== "boolean"
      )
        throw invalidFieldType();
      if (typeof entry === "number" && !Number.isFinite(entry)) throw invalidFieldType();
      return entry;
    });
  }
  if (schema.nullable !== undefined) {
    if (typeof schema.nullable !== "boolean") throw invalidFieldType();
    decoded.nullable = schema.nullable;
  }
  return decoded;
};

const matchesPrimitive = (value: unknown, type: ToolFieldPrimitive): boolean => {
  switch (type) {
    case "array":
      return Array.isArray(value);
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value);
    case "null":
      return value === null;
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    default:
      return typeof value === type;
  }
};

const sameEnumValue = (left: unknown, right: unknown) =>
  left === right || JSON.stringify(left) === JSON.stringify(right);

export const matchesToolField = (value: unknown, type: ToolFieldType): boolean => {
  if (typeof type === "string") return matchesPrimitive(value, type);
  if (isUnionType(type)) return type.some((entry) => matchesPrimitive(value, entry));
  const schema: ToolFieldSchema = type;
  if (schema.nullable === true && value === null) return true;
  if (schema.enum && !schema.enum.some((entry) => sameEnumValue(entry, value))) return false;
  if (schema.type !== undefined) {
    const declared = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!declared.some((entry) => matchesPrimitive(value, entry))) return false;
  }
  if (schema.items !== undefined) {
    const itemType = schema.items;
    if (!Array.isArray(value) || value.some((entry) => !matchesToolField(entry, itemType)))
      return false;
  }
  if (schema.properties !== undefined || schema.required !== undefined) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    const properties = schema.properties ?? {};
    if ((schema.required ?? []).some((name) => !Object.hasOwn(record, name))) return false;
    if (
      Object.entries(properties).some(
        ([name, field]) => Object.hasOwn(record, name) && !matchesToolField(record[name], field),
      )
    )
      return false;
    if (schema.additionalProperties === false) {
      if (Object.keys(record).some((name) => !Object.hasOwn(properties, name))) return false;
    } else if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
      const extraType = schema.additionalProperties;
      if (
        Object.entries(record).some(
          ([name, field]) =>
            !Object.hasOwn(properties, name) && !matchesToolField(field, extraType),
        )
      )
        return false;
    }
  }
  return true;
};

export const compatibleToolFields = (previous: ToolFieldType, next: ToolFieldType) => {
  if (JSON.stringify(previous) === JSON.stringify(next)) return true;
  if (previous === "integer" && next === "number") return true;
  if (typeof previous === "string" && isUnionType(next) && next.some((entry) => entry === previous))
    return true;
  if (
    previous === "integer" &&
    isUnionType(next) &&
    next.some((entry) => entry === "integer" || entry === "number")
  )
    return true;
  return false;
};

export const toolFields = (value: unknown) => {
  const fields = Object.entries(inputRecord(value));
  if (fields.length > 12)
    throw new NativeRequestError(400, "Invalid ANPA library tool field count.");
  return Object.fromEntries(
    fields.map(([name, type]) => [key(name), decodeFieldType(type)]),
  ) as Record<string, ToolFieldType>;
};

export const checkToolFields = (value: unknown, fields: Record<string, ToolFieldType>) => {
  const values = inputRecord(value);
  const entries = Object.entries(fields);
  if (
    Object.keys(values).length !== entries.length ||
    entries.some(
      ([field, type]) => !Object.hasOwn(values, field) || !matchesToolField(values[field], type),
    )
  )
    throw new NativeRequestError(
      400,
      "ANPA library tool values do not match the published fields.",
    );
  return values;
};

export const checkToolIdentity = (value: unknown, { id, version }: ToolReference) => {
  const result = inputRecord(value);
  if (result.id !== id || result.version !== version)
    throw new Error("ANPA library tool response does not match the pinned release.");
  return result;
};
