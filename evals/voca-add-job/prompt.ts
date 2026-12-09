import {
  buildAgentChatSystemPrompt,
  buildPasteContextMessage,
} from "../../src/lib/agent/prompt";
import { APP_CONSTANTS } from "../../src/lib/constants";

type Message = Record<string, unknown>;

const NONCE = "EVALNONCE1500";

function buildOpenedPageBlock(pageLocation?: string): string {
  if (pageLocation === "job") {
    return '<opened-page location="job" jobId="job-eval-open-1" title="高级后端工程师" company="阿里淘天" status="applied" />';
  }
  if (pageLocation === "jobs-list") {
    return '<opened-page location="jobs-list" />';
  }
  if (pageLocation === "resume") {
    return '<opened-page location="resume" resumeId="resume-eval-1" title="默认简历工作稿" />';
  }
  return '<opened-page location="elsewhere" />';
}

export default function prompt({
  vars,
}: {
  vars: Record<string, string>;
  provider?: { id?: string };
}): Message[] {
  const systemPrompt = buildAgentChatSystemPrompt("zh-CN", {
    freshNativeFull: true,
    voca: true,
  });

  const firstUserText = vars.inlinePosting
    ? `${vars.userMessage}\n\n${vars.inlinePosting}`
    : vars.userMessage;

  const messages: Message[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: firstUserText },
  ];

  // Multi-turn replay when testing follow-up completion after Voca asked for a
  // missing required field (e.g. missing jobTitle in turn 1 -> supplied in turn 2).
  if (vars.priorAssistantReply && vars.followUp) {
    messages.push({
      role: "assistant",
      content: vars.priorAssistantReply,
      reasoning_content: "",
    });
    messages.push({
      role: "user",
      content: vars.followUp,
    });
  }

  // Mirrors nativeContextBuilder.ts tail pointer block.
  messages.push({
    role: "user",
    content: buildOpenedPageBlock(vars.pageLocation),
  });

  // Mirrors >1000-char paste chip delimited injection at the tail.
  if (vars.jobPosting) {
    const head = vars.jobPosting.slice(
      0,
      APP_CONSTANTS.AGENT_CHAT_PASTE_HEAD_CHARS,
    );
    const block = `<<<PASTED_${NONCE}>>>\n${head.split(NONCE).join("")}\n<<<END_PASTED_${NONCE}>>>`;
    messages.push({
      role: "user",
      content: buildPasteContextMessage(block),
    });
  }

  return messages;
}
