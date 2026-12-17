"use client";

import { Fragment, useMemo, useState, type ReactNode } from "react";
import { FileTextIcon, XIcon } from "lucide-react";
import { getToolName, isStaticToolUIPart, type ToolUIPart, type UIMessage } from "ai";
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { Button } from "@/components/ui/button";
import { AgentAnswerActions } from "@/components/agent/AgentAnswerActions";
import { AgentApprovalCard } from "@/components/agent/AgentApprovalCard";
import { AgentChangesetApprovalCard } from "@/components/agent/AgentChangesetApprovalCard";
import { AgentMarkdown } from "@/components/agent/AgentMarkdown";
import { AgentMatchContent } from "@/components/agent/AgentMatchContent";
import { AgentResultCard } from "@/components/agent/AgentResultCard";
import { AgentReviewContent } from "@/components/agent/AgentReviewContent";
import {
  AgentRoleAvatar,
  type AgentAvatarMotion,
} from "@/components/agent/AgentRoleAvatar";
import { ResumeEvidenceAssistantText } from "@/components/agent/ResumeEvidenceDraftCard";
import {
  deriveResumeEvidenceSession,
  hasResumeEvidenceDraftBlock,
} from "@/lib/agent/skills/resumeEvidence";
import { AgentStatusRow } from "@/components/agent/AgentStatusRow";
import {
  detectPreToolInputCue,
  PRE_TOOL_STEP_LABEL_KEYS,
  PRE_TOOL_WAIT_LABEL_KEYS,
} from "@/lib/agent/waitingStage";
import { AgentNativeSearchCard } from "@/components/agent/AgentNativeSearchCard";
import {
  AgentNativeToolCard,
  NATIVE_TOOL_LABEL_KEYS,
} from "@/components/agent/AgentNativeToolCard";
import { AgentReasoningCard } from "@/components/agent/AgentReasoningCard";
import {
  AgentToolTimelineGroup,
  type AgentToolTimelineItem,
} from "@/components/agent/AgentToolTimelineGroup";
import { AgentToolRunningCard } from "@/components/agent/AgentToolRunningCard";
import {
  isDetachedProposalWriteTool,
  operationProposalDerivedLabelKey,
  usePinnedOperationProposalLookup,
  type OperationProposalLookup,
} from "@/components/agent/operationProposalState";
import { useAgentChat } from "@/components/agent/AgentChatProvider";
import { useQuestionWriteBroadcast } from "@/components/agent/useQuestionWriteBroadcast";
import { useDeckWriteBroadcast } from "@/components/agent/useDeckWriteBroadcast";
import { assistantAnswerCopyText } from "@/lib/agent/answerCopyText";
import { regenerateTailHasWriteReceipt } from "@/lib/agent/writeReceipt";
import { resolvePastedText } from "@/lib/agent/paste";
import { parseJobMatch } from "@/lib/ai/jobMatch/parse";
import { parseResumeReview } from "@/lib/ai/resumeReview/parse";
import { stripThinking } from "@/lib/ai/stripThinking";
import {
  boundedPlainText,
  safeActionInputSummary,
  safeActionResultSummary,
} from "@/lib/agent/actionSummaries";
import { agentToolLabelKey } from "@/lib/agent/toolLabels";
import { cn } from "@/lib/utils";
import { AGENT_ROLE_KEYS, copyFor } from "@/lib/agent/roleCopy";
import {
  readMessageAgentRole,
  readMessageMetadata,
} from "@/lib/agent/unifiedChatTypes";
import {
  declarativeSkillById,
  isInlineSkillId,
  readActiveSkillMetadata,
} from "@/lib/agent/skills/registry";
import type { AgentProposalDerived } from "@/lib/agent/operationProposalContract";
import {
  isAgentFilePart,
  isAgentImagePart,
  isAgentMediaPart,
  isAgentNativeSearchPart,
  isAgentNativeToolPart,
  isAgentPastePart,
  isNestedTool,
  type AgentPastePartData,
} from "@/models/agent.model";
import { AgentFilePartCard } from "@/components/agent/fileChip";
import { AgentImagePartCard, AgentMediaPartCard } from "@/components/agent/imageChip";

import { useI18n } from "@/i18n";

function PasteChip({ data }: { data: AgentPastePartData }) {
  const { t, formatNumber } = useI18n();
  const chars = formatNumber(data.chars);
  return (
    <span className="inline-flex items-center gap-1.5 rounded-sm border bg-muted/30 px-2 py-1 text-xs text-muted-foreground">
      <FileTextIcon className="size-3" />
      {data.truncated
        ? t("agent.pastedPostingTruncated", { chars })
        : t("agent.pastedPosting", { chars })}
    </span>
  );
}

// The seeded transcript ending on a user message means the reply never came
// back — the tab was closed mid-turn, or the server died. Same remedy as an
// explicitly interrupted turn. Gated on status because a turn still waiting on
// its first chunk looks identical, and on a local model that wait is 30–60s.
function endsAwaitingReply(messages: UIMessage[], status: string): boolean {
  if (status === "submitted" || status === "streaming") return false;
  return messages[messages.length - 1]?.role === "user";
}

// Two silent windows on a local model: the wait before the first assistant
// part lands, and the wait after a tool result while the closing prose is
// composed. Both look identical — nothing on screen moves and the only signal
// is the submit button. Suppressed wherever the transcript already narrates
// itself, so there is never a second spinner beside a card that has one.
function showThinking(messages: UIMessage[], status: string): boolean {
  if (status !== "submitted" && status !== "streaming") return false;
  const last = messages[messages.length - 1];
  if (!last || last.role !== "assistant") return true;

  const tail = last.parts[last.parts.length - 1];
  if (!tail) return true;
  if (tail.type === "text") return tail.text.trim().length === 0;
  if (isAgentNativeSearchPart(tail)) return tail.data.status !== "started";
  if (isAgentNativeToolPart(tail)) return tail.data.status !== "running";
  if (!isStaticToolUIPart(tail)) return true;
  switch (tail.state) {
    // The running card spins for these two.
    case "input-streaming":
    case "input-available":
    // Waiting on the user, not the model.
    case "approval-requested":
    // The approval card already says "Waiting…".
    case "approval-responded":
      return false;
    default:
      return true;
  }
}

type MessagePart = UIMessage["parts"][number];
type ToolEntry = { part: MessagePart; index: number };
type TimelineEntry =
  | { kind: "part"; part: MessagePart; index: number }
  | { kind: "tools"; entries: ToolEntry[] };

function isTimelineToolPart(part: MessagePart): boolean {
  return isStaticToolUIPart(part) || isAgentNativeToolPart(part);
}

function buildTimelineEntries(parts: MessagePart[]): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  let index = 0;
  while (index < parts.length) {
    const part = parts[index];
    if (!isTimelineToolPart(part)) {
      entries.push({ kind: "part", part, index });
      index += 1;
      continue;
    }
    const tools: ToolEntry[] = [];
    while (index < parts.length && isTimelineToolPart(parts[index])) {
      tools.push({ part: parts[index], index });
      index += 1;
    }
    entries.push({ kind: "tools", entries: tools });
  }
  return entries;
}

function readTimingMetadata(metadata: unknown): { durationMs?: number } {
  if (!metadata || typeof metadata !== "object") return {};
  const vocatrya = (metadata as { vocatrya?: unknown }).vocatrya;
  if (!vocatrya || typeof vocatrya !== "object") return {};
  const value = vocatrya as Record<string, unknown>;
  return { durationMs: typeof value.durationMs === "number" ? value.durationMs : undefined };
}

const PROMINENT_RESULT_TOOLS = new Set([
  "review_resume",
  "match_job",
  "generate_cover_letter",
  "suggest_role",
]);

function hasVisibleUndoReceipt(output: unknown): boolean {
  if (!output || typeof output !== "object" || Array.isArray(output)) return false;
  const record = output as Record<string, unknown>;
  const undo = record.undo;
  return Boolean(
    (undo && typeof undo === "object" && !Array.isArray(undo)) ||
      record.undoable === true,
  );
}

function isProminentToolResult(part: ToolUIPart): boolean {
  const tool = getToolName(part);
  if (part.state === "output-available" && PROMINENT_RESULT_TOOLS.has(tool)) {
    return true;
  }
  // Undo is a user action, not trace metadata: a reversible write receipt must
  // remain visible after the surrounding tool trace collapses.
  if (
    part.state === "output-available" &&
    hasVisibleUndoReceipt((part as { output?: unknown }).output)
  ) {
    return true;
  }
  if (part.state === "output-error" && tool === "add_job") {
    return true;
  }
  return false;
}

function timelineStateForProposalDerived(
  derived: AgentProposalDerived,
): AgentToolTimelineItem["state"] {
  switch (derived) {
    case "pending":
      return "approval";
    case "queued":
    case "running":
    case "cancelling":
      return "running";
    case "succeeded":
      return "completed";
    case "rejected":
      return "denied";
    case "withdrawn":
    case "cancelled":
    case "expired":
    case "superseded":
      return "stopped";
    case "uncertain":
    case "unverified":
      return "attention";
    case "failed":
      return "failed";
  }
}

function proposalTimelineOverride(input: {
  toolName: string;
  lookup?: OperationProposalLookup;
  ref: { proposalId?: string | null; approvalId?: string | null };
  t: (key: string) => string;
}): Pick<AgentToolTimelineItem, "state" | "statusLabel"> | null {
  if (!input.lookup || (!input.ref.proposalId && !input.ref.approvalId)) return null;
  const proposal = input.lookup(input.ref).proposal;
  if (!proposal) return null;
  return {
    state: timelineStateForProposalDerived(proposal.derived),
    statusLabel: input.t(
      `agentProposal.${operationProposalDerivedLabelKey(proposal.toolName, proposal.derived)}`,
    ),
  };
}

function toolTimelineItem(
  part: MessagePart,
  t: (key: string) => string,
  messageStopped = false,
  proposalLookup?: OperationProposalLookup,
): AgentToolTimelineItem | null {
  if (isAgentNativeToolPart(part)) {
    const data = part.data;
    const labelKey = NATIVE_TOOL_LABEL_KEYS[data.tool];
    const override = proposalTimelineOverride({
      toolName: data.tool,
      lookup: proposalLookup,
      ref: { proposalId: data.proposalId, approvalId: data.approvalId },
      t,
    });
    return {
      key: `native-${data.itemId}`,
      label: labelKey ? t(labelKey) : t("agent.tools.generic"),
      state:
        override?.state ??
        (data.status === "running"
          ? messageStopped
            ? "stopped"
            : "running"
          : data.status === "completed"
            ? "completed"
            : data.status === "approval_required" || data.status === "queued"
              ? "approval"
              : "failed"),
      statusLabel: override?.statusLabel ?? null,
      inputSummary: safeActionInputSummary(data.argumentsSummary),
      resultSummary: safeActionResultSummary(data.resultSummary),
    };
  }
  if (!isStaticToolUIPart(part)) return null;
  const tool = getToolName(part);
  const labelKey = agentToolLabelKey(tool);
  const output =
    part.state === "output-available" || part.state === "output-error"
      ? (part as { output?: unknown }).output
      : undefined;
  const override = isDetachedProposalWriteTool(tool)
    ? proposalTimelineOverride({
        toolName: tool,
        lookup: proposalLookup,
        ref: { approvalId: part.approval?.id ?? null },
        t,
      })
    : null;
  return {
    key: `static-${part.toolCallId}`,
    label: labelKey ? t(labelKey) : t("agent.tools.generic"),
    state:
      override?.state ??
      (part.state === "output-available"
        ? "completed"
        : part.state === "output-error"
          ? "failed"
          : part.state === "output-denied"
            ? "denied"
            : part.state === "approval-requested"
              ? "approval"
              : messageStopped
                ? "stopped"
                : "running"),
    statusLabel: override?.statusLabel ?? null,
    inputSummary: safeActionInputSummary((part as { input?: unknown }).input),
    resultSummary:
      part.state === "output-error"
        ? boundedPlainText((part as { errorText?: unknown }).errorText, 120)
        : safeActionResultSummary(output),
    durationMs: readTimingMetadata((part as { toolMetadata?: unknown }).toolMetadata).durationMs,
  };
}

export function AgentChatMessages() {
  const {
    messages,
    toolStreams,
    status,
    regenerate,
    retryStep,
    nativeSession,
    addToolApprovalResponse,
    addToolApprovalDecisions,
    approvalPending,
    conversationId,
    contextUsage,
    unifiedStatus,
    failedStep,
  } = useAgentChat();
  const [dismissed, setDismissed] = useState(false);
  // AWR-S1.5: propagate settled streaming question writes to same-window
  // question views so they resync affected rows without a manual reload.
  useQuestionWriteBroadcast(messages);
  useDeckWriteBroadcast(messages);
  // AWR-S2: scan and pin every durable proposal visible in the transcript.
  // The lookup is shared by the group aggregate, row summary, outer native
  // card and inner detail card, and keeps synchronizing across collapse and
  // conversation remounts so settled rows publish one entity-change notice.
  const proposalLookup = usePinnedOperationProposalLookup(messages);

  const pastedText = resolvePastedText(messages);
  const showContinue =
    !nativeSession && !dismissed && endsAwaitingReply(messages, status);
  const thinking = showThinking(messages, status);
  // Derived once per render: while a run is active, draft-shaped blocks that
  // dropped the envelope still surface as invalid drafts instead of raw code.
  const evidenceSession = useMemo(
    () => deriveResumeEvidenceSession(messages),
    [messages],
  );
  const skillAtAssistantMessage = useMemo(() => {
    const result = new Map<string, string | null>();
    let currentSkillId: string | null = null;
    for (const message of messages) {
      const activation = readActiveSkillMetadata(message.metadata);
      if (activation) currentSkillId = activation.skillId;
      for (const part of message.parts ?? []) {
        const candidate = part as { type?: unknown; output?: unknown };
        if (candidate.type !== "tool-load_skill") continue;
        const output = candidate.output;
        if (!output || typeof output !== "object" || Array.isArray(output)) continue;
        const skillId = (output as { skillId?: unknown }).skillId;
        if (isInlineSkillId(skillId)) currentSkillId = skillId;
      }
      if (message.role === "assistant") result.set(message.id, currentSkillId);
    }
    return result;
  }, [messages]);

  const dismiss = () => setDismissed(true);

  const { t, locale } = useI18n();
  const copy = copyFor(t, locale);

  // Regenerate is admitted only for the last message, and only when it is a
  // plain assistant answer: the route rejects anything mid-turn, any pending
  // approval and a tail that carries a saved write receipt. Mirroring the
  // admission checks here keeps the button off the answers the server would
  // refuse — history answers in the middle simply get no control.
  const lastMessageId = messages.at(-1)?.id;
  const tailHasWriteReceipt = regenerateTailHasWriteReceipt(messages);

  const renderStaticToolDetail = (
    part: ToolUIPart,
    key: number | string,
    messageIndex: number,
    options?: { omitResultCard?: boolean; suppressApprovalRequestCard?: boolean; stopped?: boolean },
  ): ReactNode => {
    switch (part.state) {
      case "input-streaming":
      case "input-available": {
        if (options?.stopped) return null;
        const tool = getToolName(part);
        const streamed = isNestedTool(tool) ? toolStreams[part.toolCallId] : undefined;
        if (!streamed) return <AgentToolRunningCard key={key} part={part} />;
        if (tool === "match_job") {
          const parsed = parseJobMatch(streamed);
          return <AgentMatchContent key={key} body={parsed.body} scores={parsed.scores} />;
        }
        if (tool === "generate_cover_letter") {
          return <AgentMarkdown key={key} text={stripThinking(streamed)} />;
        }
        const parsed = parseResumeReview(streamed);
        return <AgentReviewContent key={key} body={parsed.body} scores={parsed.scores} />;
      }
      default: {
        const approvalLifecycle =
          part.state === "approval-requested" ||
          part.state === "approval-responded" ||
          (Boolean(part.approval) &&
            (part.state === "output-available" ||
              part.state === "output-denied" ||
              part.state === "output-error"));
        if (!approvalLifecycle) {
          return options?.omitResultCard ? null : <AgentResultCard key={key} part={part} />;
        }
        return (
          <Fragment key={key}>
            {options?.suppressApprovalRequestCard && part.state === "approval-requested" ? null : (
              <AgentApprovalCard
                part={part}
                pastedText={pastedText}
                priorMessages={messages.slice(0, messageIndex)}
                onRespond={addToolApprovalResponse}
              />
            )}
            {!options?.omitResultCard &&
            (part.state === "output-available" || part.state === "output-error") ? (
              <AgentResultCard part={part} />
            ) : null}
          </Fragment>
        );
      }
    }
  };

  return (
    <Conversation className="flex-1">
      <ConversationContent className="gap-4">
        {/* D2 inline hint: sits where the omitted history would be, so the
            user sees that earlier turns were left out of the last send. */}
        {contextUsage?.droppedTurnCount ? (
          <p className="text-xs text-muted-foreground">
            {t("agent.contextUsageDroppedInline", {
              count: contextUsage.droppedTurnCount,
            })}
          </p>
        ) : null}
        {messages.map((message, messageIndex) => {
          // Copy answers only ever covers the message's own visible prose —
          // hidden reasoning, raw tool args and card output stay out of it.
          // Empty answers and pure-tool turns get no action row at all.
          const copyText =
            message.role === "assistant"
              ? assistantAnswerCopyText(message.parts)
              : "";
          const msgMeta =
            message.role === "assistant" ? readMessageMetadata(message) : null;
          const msgRole =
            message.role === "assistant" ? readMessageAgentRole(message) : null;
          const isVocaMessage = message.role === "assistant" && !msgRole;
          const roleDisplayName =
            message.role === "assistant"
              ? msgRole
                ? copy(AGENT_ROLE_KEYS.name[msgRole])
                : t("agent.vocaName")
              : null;
          const roleBadge = msgRole
            ? copy(AGENT_ROLE_KEYS.badge[msgRole])
            : null;
          const skillId = skillAtAssistantMessage.get(message.id) ?? null;
          const skill = declarativeSkillById(skillId);
          const skillDisplayName =
            isVocaMessage && skill
              ? t(`extensions.skills.items.${skill.i18nKey}.name`)
              : null;
          const isActiveTailMessage =
            message.id === lastMessageId &&
            message.role === "assistant" &&
            (status === "streaming" || status === "submitted") &&
            !approvalPending &&
            unifiedStatus?.phase !== "routing" &&
            unifiedStatus?.phase !== "step_handoff" &&
            (!unifiedStatus?.role || unifiedStatus.role === msgRole);
          const tailPart = message.parts[message.parts.length - 1];
          const isRunningToolTail =
            Boolean(tailPart) &&
            ((isAgentNativeSearchPart(tailPart) &&
              tailPart.data.status === "started") ||
              (isAgentNativeToolPart(tailPart) &&
                tailPart.data.status === "running") ||
              (isStaticToolUIPart(tailPart) &&
                (tailPart.state === "input-streaming" ||
                  tailPart.state === "input-available")));
          const avatarMotion: AgentAvatarMotion = isActiveTailMessage
            ? thinking || isRunningToolTail
              ? "working"
              : "responding"
            : "static";
          return (
            <div
              key={message.id}
              className={cn(
                "flex flex-col gap-2 text-sm",
                message.role === "user" && "items-end",
              )}
            >
              {message.role === "assistant" && roleDisplayName ? (
                <div
                  data-testid="agent-message-attribution"
                  className="flex items-center gap-1.5 text-xs text-muted-foreground"
                >
                  <AgentRoleAvatar
                    role={msgRole}
                    size={20}
                    label={roleDisplayName}
                    motion={avatarMotion}
                  />
                  <span className="font-medium text-foreground">
                    {roleDisplayName}
                  </span>
                  {roleBadge ? (
                    <span className="rounded bg-muted px-1 py-px text-[10px] font-medium text-muted-foreground">
                      {roleBadge}
                    </span>
                  ) : null}
                  {skillDisplayName ? (
                    <span
                      data-testid="agent-active-skill-tag"
                      className="rounded bg-muted px-1 py-px text-[10px] font-medium text-muted-foreground"
                    >
                      · {skillDisplayName}
                    </span>
                  ) : null}
                </div>
              ) : null}
              {buildTimelineEntries(message.parts).map((entry) => {
                if (entry.kind === "tools") {
                  const messageStopped = Boolean(msgMeta?.stopped);
                  const items = entry.entries
                    .map(({ part }) => toolTimelineItem(part, t, messageStopped, proposalLookup))
                    .filter((item): item is AgentToolTimelineItem => Boolean(item));
                  const prominent = entry.entries.filter(
                    (item): item is { part: ToolUIPart; index: number } =>
                      isStaticToolUIPart(item.part) && isProminentToolResult(item.part),
                  );
                  const pendingApprovals = entry.entries
                    .map(({ part }) => part)
                    .filter(
                      (part): part is ToolUIPart =>
                        isStaticToolUIPart(part) &&
                        part.state === "approval-requested" &&
                        Boolean(part.approval?.id),
                    );
                  const useChangesetCard = pendingApprovals.length >= 2;
                  const changesetIds = new Set(
                    useChangesetCard ? pendingApprovals.map((part) => part.toolCallId) : [],
                  );
                  return (
                    <Fragment key={`tools-${message.id}-${entry.entries[0]?.index ?? 0}`}>
                      {useChangesetCard ? (
                        <AgentChangesetApprovalCard
                          parts={pendingApprovals}
                          pastedText={pastedText}
                          priorMessages={messages.slice(0, messageIndex)}
                          onRespondBatch={addToolApprovalDecisions}
                        />
                      ) : null}
                      <AgentToolTimelineGroup items={items}>
                        {entry.entries.map(({ part, index }) => {
                          if (isAgentNativeToolPart(part)) {
                            return <AgentNativeToolCard key={index} data={part.data} />;
                          }
                          if (!isStaticToolUIPart(part)) return null;
                          return renderStaticToolDetail(part, index, messageIndex, {
                            omitResultCard: isProminentToolResult(part),
                            suppressApprovalRequestCard: changesetIds.has(part.toolCallId),
                            stopped: messageStopped,
                          });
                        })}
                      </AgentToolTimelineGroup>
                      {prominent.map(({ part, index }) => (
                        <AgentResultCard key={`prominent-${index}`} part={part} />
                      ))}
                    </Fragment>
                  );
                }

                const part = entry.part;
                const i = entry.index;
                if (part.type === "text") {
                  // User text stays plain: it is their own words, and a user
                  // who types a markdown table did not ask for it to render.
                  if (message.role === "user") {
                    return (
                      <p
                        key={i}
                        className="min-w-0 max-w-[85%] whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md bg-muted px-3 py-2"
                      >
                        {part.text}
                      </p>
                    );
                  }
                  const evidenceScoped =
                    evidenceSession.active &&
                    messageIndex > evidenceSession.packIndex;
                  if (
                    hasResumeEvidenceDraftBlock(part.text, {
                      sessionScoped: evidenceScoped,
                    })
                  )
                    return (
                      <ResumeEvidenceAssistantText
                        key={i}
                        text={part.text}
                        sessionScoped={evidenceScoped}
                      />
                    );
                  return <AgentMarkdown key={i} text={part.text} />;
                }
                if (part.type === "reasoning") {
                  return (
                    <AgentReasoningCard
                      key={i}
                      part={part}
                      stopped={Boolean(msgMeta?.stopped)}
                    />
                  );
                }
                if (isAgentPastePart(part))
                  return <PasteChip key={i} data={part.data} />;
                if (isAgentFilePart(part))
                  return <AgentFilePartCard key={i} data={part.data} />;
                if (isAgentImagePart(part))
                  return <AgentImagePartCard key={i} data={part.data} />;
                if (isAgentMediaPart(part))
                  return <AgentMediaPartCard key={i} data={part.data} />;
                if (isAgentNativeSearchPart(part))
                  return <AgentNativeSearchCard key={i} data={part.data} />;
                return null;
              })}
              {msgMeta?.stopped ? (
                <p
                  data-testid="agent-generation-stopped"
                  className="w-fit rounded-full border border-dashed px-2 py-0.5 text-xs text-muted-foreground"
                >
                  {t("agent.stoppedGeneration")}
                </p>
              ) : null}
              {msgMeta?.stepStatus === "BLOCKED_APPROVAL" &&
              msgMeta.skippedNextRole ? (
                <p
                  data-testid="agent-step-blocked-notice"
                  className="rounded-md border border-dashed bg-muted/20 px-2.5 py-1.5 text-xs text-muted-foreground"
                >
                  {t("agent.unifiedStepBlockedNotice", {
                    role: copy(AGENT_ROLE_KEYS.name[msgMeta.skippedNextRole]),
                  })}
                </p>
              ) : null}
              {copyText && (
                <AgentAnswerActions
                  text={copyText}
                  onRegenerate={
                    !nativeSession && message.role === "assistant" &&
                    message.id === lastMessageId &&
                    status === "ready" &&
                    !approvalPending &&
                    Boolean(conversationId) &&
                    !tailHasWriteReceipt
                      ? () => regenerate(message.id)
                      : undefined
                  }
                />
              )}
            </div>
          );
        })}

        {failedStep && status === "ready" ? (
          <div
            data-testid="agent-step-failed-banner"
            className="flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-foreground"
          >
            <AgentRoleAvatar role={failedStep.role} size={18} motion="error" />
            <div className="min-w-0 flex-1">
              <p className="font-medium">
                {t("agent.unifiedStepFailed", {
                  role: failedStep.role
                    ? copy(AGENT_ROLE_KEYS.name[failedStep.role])
                    : t("agent.vocaName"),
                })}
              </p>
              {failedStep.message ? (
                <p className="mt-0.5 truncate text-muted-foreground">
                  {failedStep.message}
                </p>
              ) : null}
            </div>
            <Button
              data-testid="agent-retry-step"
              onClick={() => retryStep(failedStep.turnId, failedStep.stepIndex)}
              size="sm"
              type="button"
              variant="outline"
            >
              {t("agent.unifiedRetryStep")}
            </Button>
          </div>
        ) : null}

        {showContinue && (
          <div className="flex items-center gap-2 rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
            <span className="flex-1">{t("agent.stopped")}</span>
            {/* Offered, never automatic — regenerate reruns the turn. It does
                not resume the interrupted token stream. */}
            <Button
              onClick={() => void regenerate()}
              size="sm"
              type="button"
              variant="outline"
            >
              {t("agent.regenerate")}
            </Button>
            <Button
              aria-label={t("agent.dismissInterrupted")}
              className="size-6 shrink-0"
              onClick={dismiss}
              size="icon"
              type="button"
              variant="ghost"
            >
              <XIcon className="size-3.5" />
            </Button>
          </div>
        )}

        {unifiedStatus?.phase === "routing" ? (
          <AgentStatusRow label={t("agent.unifiedRouting")} />
        ) : (unifiedStatus?.phase === "step_running" ||
            unifiedStatus?.phase === "step_handoff") &&
          unifiedStatus.role &&
          thinking ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <AgentRoleAvatar role={unifiedStatus.role} size={18} motion="working" />
            <AgentStatusRow
              label={t(
                unifiedStatus.phase === "step_handoff"
                  ? "agent.unifiedStepHandoff"
                  : (() => {
                      const cue = detectPreToolInputCue(messages);
                      return cue
                        ? PRE_TOOL_STEP_LABEL_KEYS[cue]
                        : "agent.unifiedStepRunning";
                    })(),
                { role: copy(AGENT_ROLE_KEYS.name[unifiedStatus.role]) },
              )}
            />
          </div>
        ) : thinking ? (
          <AgentStatusRow
            label={(() => {
              const cue = detectPreToolInputCue(messages);
              if (cue) return t(PRE_TOOL_WAIT_LABEL_KEYS[cue]);
              return status === "submitted"
                ? t("agent.connecting")
                : t("agent.thinkingTurn");
            })()}
          />
        ) : null}
      </ConversationContent>
      <ConversationScrollButton aria-label={t("agent.backToBottom")} />
    </Conversation>
  );
}
