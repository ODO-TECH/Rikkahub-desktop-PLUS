import { useSearchParams } from "react-router";
import { useConversationStore } from "~/stores/conversation-store";
import { usePaneContainer } from "~/components/workspace/pane-container-context";
import { CHAT_CONTAINER } from "~/stores/container-tabs-store";

/** Follow this pane's conversation or draft, including the next-turn Chat switch. */
export function useComposerMode(conversationId?: string | null) {
  const [params] = useSearchParams();
  const container = usePaneContainer();
  const kind = useConversationStore(s => conversationId ? s.entries[conversationId]?.detail?.conversationKind : undefined);
  const savedMode = useConversationStore(s => conversationId ? s.entries[conversationId]?.detail?.executionMode : undefined);
  const loaded = useConversationStore(s => !conversationId || Boolean(s.entries[conversationId]?.detail));
  const workspace = container !== CHAT_CONTAINER;
  const chatOnly = !workspace || (conversationId ? kind === "chat" : params.get("mode") === "chat");
  const mode: "agent" | "chat" = chatOnly || !loaded ? "chat"
    : conversationId ? savedMode ?? "agent" : params.get("turn") === "chat" ? "chat" : "agent";
  return { mode, chatOnly, workspace };
}
