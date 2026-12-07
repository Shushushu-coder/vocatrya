"use client";

import { useI18n } from "@/i18n";
import { AGENT_ROSTER, copyFor } from "@/lib/agent/roleCopy";
import { isAgentRole } from "@/lib/agent/agentRoles";
import type { AgentSuggestRoleResult } from "@/models/agent.model";

// Historical MAO-B suggest_role output remains readable, but VOCA-S3 removes
// the one-tap sibling transfer: the global Voca assistant continues in place.
export function SuggestRoleResult({
  output,
}: {
  output: AgentSuggestRoleResult;
  toolCallId?: string;
}) {
  const { t, locale } = useI18n();
  if (!isAgentRole(output.role)) return null;
  const copy = copyFor(t, locale);
  const name = copy(AGENT_ROSTER[output.role].nameKey);
  return (
    <div className="flex flex-col gap-2 text-sm">
      <p className="text-muted-foreground">
        {copy("agent.suggestRoleBetterFit").replaceAll("{name}", name)}
      </p>
    </div>
  );
}
