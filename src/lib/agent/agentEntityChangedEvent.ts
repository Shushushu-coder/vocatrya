import { TODAY_PLAN_CHANGED_EVENT } from "@/lib/todayPlan/types";

/** Client-safe durable-write entity refresh notification. The detail is
 * deliberately limited to stable identity/entity metadata — never proposal
 * input, answers, profile values or remote content. */
export const AGENT_ENTITY_CHANGED_EVENT = "vocatrya:agent-entity-changed";

export type AgentEntityChangedDetail = {
  proposalId: string;
  revision: number;
  toolName: string;
  entity?: string;
  entityId?: string;
  entityIds?: string[];
  at: string;
};

export function publishAgentEntityChanged(detail: AgentEntityChangedDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<AgentEntityChangedDetail>(AGENT_ENTITY_CHANGED_EVENT, { detail }));
  // TodayPlan already owns a narrow badge/popover refresh channel. Bridge the
  // durable proposal backbone into it here so remounted or collapsed proposal
  // cards still refresh the visible plan exactly once per durable revision.
  if (detail.toolName === "today_plan") {
    window.dispatchEvent(new Event(TODAY_PLAN_CHANGED_EVENT));
  }
}

export function subscribeAgentEntityChanged(
  listener: (detail: AgentEntityChangedDetail) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const wrapped = (event: Event) => {
    const detail = (event as CustomEvent<AgentEntityChangedDetail>).detail;
    if (detail?.proposalId && detail.toolName) listener(detail);
  };
  window.addEventListener(AGENT_ENTITY_CHANGED_EVENT, wrapped);
  return () => window.removeEventListener(AGENT_ENTITY_CHANGED_EVENT, wrapped);
}
