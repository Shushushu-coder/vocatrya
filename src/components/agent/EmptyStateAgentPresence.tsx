"use client";

import { useRef } from "react";
import { VocatryaMark, type VocatryaMarkHandle } from "@/components/brand/VocatryaMark";
import { useAgentChat } from "@/components/agent/AgentChatProvider";
import { useI18n } from "@/i18n";
import styles from "./empty-state.module.css";

export function EmptyStateAgentPresence() {
  const mark = useRef<VocatryaMarkHandle>(null);
  const { focusComposer } = useAgentChat();
  const { t } = useI18n();

  return (
    <button
      type="button"
      aria-label={t("agent.focusComposer")}
      className={styles.markButton}
      onClick={() => {
        focusComposer();
        mark.current?.twist();
      }}
    >
      <VocatryaMark ref={mark} size={72} animated state="idle" className={styles.mark} />
    </button>
  );
}
