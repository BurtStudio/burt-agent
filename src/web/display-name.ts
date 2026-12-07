export function displayName(value: unknown): string | undefined {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) return undefined;
  const name = value.trim();
  return name.length > 0 && name.length <= 120 ? name : undefined;
}
