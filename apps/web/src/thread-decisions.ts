import type { HumanBlockAnswer, ThreadRecord } from "./types.ts";

export function parseReferenceDirs(raw: string): string[] {
  return raw.split(/\r?\n/).map(line => line.trim().replace(/^(["'])(.*)\1$/, "$2").trim()).filter(Boolean);
}

export function humanBlockAnswer(choice: number | null, text: string, dirs: string[], missingVerify: boolean): HumanBlockAnswer | null {
  const trimmed = text.trim();
  if (missingVerify ? !trimmed : choice === null && !trimmed && !dirs.length) return null;
  return {
    ...(missingVerify ? { verifyCommand: trimmed } : {
      ...(choice !== null && { choice }),
      ...(trimmed && { text: trimmed }),
    }),
    ...(dirs.length && { referenceDirs: dirs }),
  };
}

export function managedCardIds(thread: Pick<ThreadRecord, "status" | "pendingCardId" | "pendingDecision" | "timeline">) {
  const ids = new Set<number>();
  if (thread.status === "blocked_on_human" || thread.status === "awaiting_approval" ||
      (thread.status === "ready_to_merge" && thread.pendingDecision?.kind === "merge_confirm")) {
    if (thread.pendingCardId != null) ids.add(thread.pendingCardId);
    if (thread.pendingDecision) ids.add(thread.pendingDecision.cardId);
    if (thread.status === "blocked_on_human") {
      for (let i = thread.timeline.length - 1; i >= 0; i--) {
        const event = thread.timeline[i];
        if (event.kind !== "human_card") continue;
        if (event.autoloopCardId !== undefined) ids.add(event.autoloopCardId);
        break;
      }
    }
  }
  return ids;
}
