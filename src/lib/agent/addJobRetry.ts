import type { UIMessage } from "ai";
import { isAgentImagePart, isAgentPastePart } from "@/models/agent.model";
import type { BeforeWriteVerifyResult } from "./beforeWriteVerify";
import { materializeAddJobSpanInput } from "./jobDescriptionSpan";

type Attempt = {
  id: string;
  target: string;
  pending: Set<string>;
  lastError?: string;
};

type Args = Record<string, unknown>;
const facts = ["location", "salaryRange", "deadlineOn", "dueDate", "jobUrl"];
const value = (v: unknown) => typeof v === "string" ? v.trim() : "";

// A fresh instance belongs to one API tool set or one Native MCP ticket.
// Remember field names only. Never copy values/evidence between attempts.
export class AddJobRetries {
  private attempts = new Map<string, Attempt>();
  private submitted = new Set<string>();

  // Reserve synchronously before the first async write. Two corrected calls
  // can both pass validation before either has created its proposal or job.
  reserve(id: string): boolean {
    if (this.submitted.has(id)) return false;
    this.submitted.add(id);
    return true;
  }

  release(id: string) {
    this.submitted.delete(id);
  }

  check(
    raw: Args,
    verified: BeforeWriteVerifyResult,
    messages?: readonly UIMessage[],
    pastedText?: string,
  ): BeforeWriteVerifyResult {
    const company = value(raw.company);
    const title = value(raw.jobTitle);
    if (!company || !title) return verified;
    const target = JSON.stringify([company, title]);
    const retryId = value(raw.retryId);
    // Explicit correlation survives title corrections. Without it only an
    // unambiguous exact target may pick up an earlier failure.
    const matches = [...this.attempts.values()].filter(a => a.target === target);
    if (!retryId && matches.length > 1) {
      return { ok: false, validationError: "Multiple attempts match this job. Use the retryId for the intended posting." };
    }
    const previous = retryId ? this.attempts.get(retryId) : matches.length === 1 ? matches[0] : undefined;
    if (retryId && previous && matches.some(a => a !== previous)) {
      return { ok: false, validationError: "The retryId conflicts with another posting. Check the target before retrying." };
    }
    if (retryId && !previous) {
      return { ok: false, validationError: "Unknown add_job retryId for this turn. Check the target and use only its current retryId." };
    }
    if (previous && this.submitted.has(previous.id)) {
      return { ok: false, validationError: "This correction was already submitted. Check its approval or saved job before making changes. Do not add it again." };
    }
    const pending = new Set(previous?.pending);
    const fail = (message: string): BeforeWriteVerifyResult => {
      for (const key of facts) if (value(raw[key])) pending.add(key);
      if (value(raw.jobDescriptionStart) || value(raw.jobDescriptionEnd) ||
          (value(raw.jobDescription) && value(raw.jobDescription) !== "N/A")) pending.add("jobDescription");
      const id = previous?.id ?? crypto.randomUUID();
      this.attempts.set(id, { id, target, pending, lastError: message });
      const hint = previous?.lastError === message
        ? "Do not repeat unchanged. If unresolved, explain the missing information and ask the user."
        : "Keep all supplied fields when correcting this job.";
      return { ok: false, validationError: message + " " + hint + " retryId=" + id };
    };
    if (!verified.ok) return fail(verified.validationError);

    const latest = messages?.findLast(m => m.role === "user");
    const image = latest?.parts.some(isAgentImagePart);
    // Match the long-description threshold advertised in the prompt.
    const paste = latest?.parts.some(
      p => isAgentPastePart(p) && !p.data.consumed && p.data.text.trim().length > 150,
    );
    const span = materializeAddJobSpanInput(verified.input, messages, pastedText);
    if (!span.ok) {
      const hint = image
        ? "For screenshots, transcribe the visible job description directly into jobDescription, without text anchors. "
        : "";
      return fail("invalid input: " + hint + span.error);
    }

    const description = value(pastedText) || value(span.input.jobDescription);
    if (image || paste) pending.add("jobDescription");
    const absent = Array.isArray(raw.reviewedAbsent) ? raw.reviewedAbsent : [];
    const missing = [...pending].filter(key => {
      if (key === "jobDescription" && description && description !== "N/A") return false;
      if (key === "deadlineOn" || key === "dueDate") {
        if (value(raw.deadlineOn) || value(raw.dueDate)) return false;
      }
      return !absent.includes(key) && (key === "jobDescription" || !value(raw[key]));
    });
    if (missing.length) {
      return fail("Check missing fields: " + missing.join(", ") +
        ". Review the posting and transcribe relevant screenshot text into jobDescription. Use reviewedAbsent only for confirmed absence or explicit user exclusion, never to skip a failed extraction.");
    }
    if (previous) previous.target = target;
    return { ...verified, input: span.input, ...(previous && { addJobRetryId: previous.id }) };
  }
}
