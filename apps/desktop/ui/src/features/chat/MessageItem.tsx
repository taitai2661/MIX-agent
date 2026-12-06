/// Backward-compat wrapper: the memoized row renderer lives in
/// `MessageRow.tsx` (extracted so `Transcript.tsx` has a single stable row
/// component to hand to a virtualizer later). Existing
/// `import { MessageItem } from "./MessageItem"` paths keep working.
import { memo } from "react";
import { MessageRow, type MessageRowProps } from "./MessageRow";

export type MessageItemProps = MessageRowProps;
export { hintWithKeys } from "./MessageRow";

export const MessageItem = memo(function MessageItem(props: MessageItemProps) {
  return <MessageRow {...props} />;
});
