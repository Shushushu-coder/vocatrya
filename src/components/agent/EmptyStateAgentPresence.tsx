"use client";

import { AgentRoleAvatar } from "@/components/agent/AgentRoleAvatar";
import { useAgentChat } from "@/components/agent/AgentChatProvider";
import { useI18n } from "@/i18n";
import styles from "./empty-state.module.css";

export function EmptyStateAgentPresence() {
  const { focusComposer } = useAgentChat();
  const { t } = useI18n();

  return (
    <button
      type="button"
      aria-label={t("agent.focusComposer")}
      className={styles.markButton}
      onClick={() => focusComposer()}
    >
      <AgentRoleAvatar role={null} size={72} motion="idle" className={styles.mark} />
    </button>
  );
}
