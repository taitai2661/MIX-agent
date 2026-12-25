import { loadComposerDraft, saveComposerDraft } from "@/lib/drafts";

type Receiver = { slot: string | null; append: (text: string) => void };
let receiver: Receiver | undefined;
export function listenDraft(slot: string | null, append: Receiver["append"]) {
  const current = { slot, append };
  receiver = current;
  return () => {
    if (receiver === current) receiver = undefined;
  };
}
export function appendDraft(text: string, slot?: string) {
  if (receiver && (slot === undefined || slot === receiver.slot)) {
    receiver.append(text);
    return true;
  }
  if (slot) {
    const next = [loadComposerDraft(slot), text].filter(Boolean).join("\n");
    saveComposerDraft(slot, next);
    return loadComposerDraft(slot) === next;
  }
  return false;
}
