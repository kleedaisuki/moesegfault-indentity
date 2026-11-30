export function inputObject(
  value: unknown,
  fields: readonly string[],
  required: readonly string[] = [],
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("invalid input");
  const obj = value as Record<string, unknown>;
  if (
    Object.keys(obj).some((key) => !fields.includes(key)) ||
    required.some((key) => typeof obj[key] !== "string") ||
    fields.some(
      (key) =>
        obj[key] != null &&
        !["mobile", "profile", "interests"].includes(key) &&
        typeof obj[key] !== "string",
    )
  )
    throw new Error("invalid input");
  return obj;
}
