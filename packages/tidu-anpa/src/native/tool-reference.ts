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

const fieldTypes = ["string", "number", "integer", "boolean", "object", "array", "null"] as const;
export type ToolFieldType = (typeof fieldTypes)[number];

const isFieldType = (value: unknown): value is ToolFieldType =>
  fieldTypes.some((fieldType) => value === fieldType);

export const toolFields = (value: unknown) => {
  const fields = Object.entries(inputRecord(value));
  if (fields.length > 12)
    throw new NativeRequestError(400, "Invalid ANPA library tool field count.");
  return Object.fromEntries(
    fields.map(([name, type]) => {
      if (!isFieldType(type))
        throw new NativeRequestError(400, "Invalid ANPA library tool field type.");
      return [key(name), type];
    }),
  );
};

export const matchesToolField = (value: unknown, type: ToolFieldType): boolean => {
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
