/** Parse comma-, semicolon-, or newline-separated relative file-domain paths for Night Shift scheduling. */
export function parseTouchedAreasInput(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[\r\n,;，；、]+/)) {
    const cleaned = part
      .trim()
      .replaceAll("\\", "/")
      .replace(/^(?:\.\/)+/, "")
      .replace(/\/+$/, "");
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
  }
  return result;
}

/** Format saved touchedAreas into an editable comma-separated string. */
export function formatTouchedAreasInput(areas?: string[]): string {
  return Array.isArray(areas) && areas.length > 0 ? areas.join(", ") : "";
}

/**
 * Count unfinished Night Shift items missing touchedAreas when concurrency > 1.
 * Night Shift conservatively treats empty touchedAreas as overlapping every other item,
 * so multi-lane queues with empty areas degrade to 1-lane serial execution.
 */
export function countSerialFallbackItems(
  items: ReadonlyArray<{ status?: string; touchedAreas?: string[] }>,
  maxConcurrency?: number,
): number {
  if ((maxConcurrency ?? 2) <= 1) return 0;
  const runnable = items.filter(item => item.status !== "completed" && item.status !== "skipped");
  if (runnable.length < 2) return 0;
  return runnable.filter(item => !item.touchedAreas || item.touchedAreas.length === 0).length;
}
