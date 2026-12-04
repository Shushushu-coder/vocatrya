import { appState, clearAutofillProgress, getAutofillAiSnapshot, sanitizeAutofillAiUsage, startAutofillRun } from "../state.js";
import { applyAutofillPlan } from "./fill.js";
import { generateAutofillPlan } from "./plan.js";
import { findFieldElement, getControlCurrentValue } from "./scan.js";
import { normalizeText } from "./utils.js";
import { detectFrameworkWriter } from "./writers/index.js";

// Write-preview gate. OJAF_PREVIEW_AUTOFILL builds the same plan the fill path
// uses, renders a view-model of every candidate (label, current value, value
// that would be written, writer guess) and parks it on appState.pendingAutofill.
// Nothing is written to the page until OJAF_CONFIRM_AUTOFILL consumes the
// pending plan through the normal applyAutofillPlan path.


function readCurrentDisplayValue(element) {
  if (!element) {
    return "";
  }
  try {
    const detected = detectFrameworkWriter(element, null, null);
    if (detected) {
      return normalizeText(detected.writer.readback?.(element, detected) || "", 160);
    }
    return normalizeText(getControlCurrentValue(element) || element.value || element.textContent || "", 160);
  } catch {
    return "";
  }
}


export function buildAutofillPreview(plan, autoFillIds) {
  const autoFillSet = autoFillIds instanceof Set ? autoFillIds : new Set(autoFillIds || []);
  const candidates = Array.isArray(plan?.candidates) ? plan.candidates : [];
  const fields = candidates.map((candidate) => {
    const element = findFieldElement(candidate?.field);
    const detected = element ? detectFrameworkWriter(element, candidate?.field, candidate) : null;
    return {
      candidateId: candidate?.id || "",
      fieldId: candidate?.field?.fieldId || "",
      label: candidate?.fieldLabel || candidate?.sourceLabel || candidate?.id || "",
      section: candidate?.section || candidate?.field?.section || "",
      value: candidate?.formattedValue ?? candidate?.value ?? "",
      currentValue: readCurrentDisplayValue(element),
      willFill: autoFillSet.has(candidate?.id),
      alreadyMatches: Boolean(candidate?.alreadyMatches),
      writeMode: candidate?.writeMode || "",
      writerId: detected?.writer?.id || (element ? "native" : ""),
      warning: candidate?.warning || ""
    };
  });

  const unmatchedBlocks = Array.isArray(plan?.unmatchedBlocks) ? plan.unmatchedBlocks : [];
  return {
    fields,
    unmatchedBlocks: unmatchedBlocks.map((block) => block?.label || ""),
    counts: {
      total: fields.length,
      willFill: fields.filter((field) => field.willFill).length,
      alreadyMatches: fields.filter((field) => field.alreadyMatches).length,
      unresolved: fields.filter((field) => field.willFill && !field.writerId).length,
      unmatchedBlocks: unmatchedBlocks.length
    }
  };
}


export async function runAutofillPreview() {
  if (appState.autofillInProgress) {
    return { ok: false, reason: "busy" };
  }

  const planResult = await generateAutofillPlan({});
  if (!planResult?.ok) {
    return planResult || { ok: false, reason: "plan failed" };
  }

  const plan = planResult.plan;
  const autoFillIds = plan?.autoFillIds instanceof Set
    ? plan.autoFillIds
    : new Set(Array.isArray(plan?.autoFillIds) ? plan.autoFillIds : []);
  const preview = buildAutofillPreview(plan, autoFillIds);
  const aiUsage = sanitizeAutofillAiUsage(planResult.aiUsage || getAutofillAiSnapshot());

  appState.pendingAutofill = {
    plan,
    autoFillIds,
    createdAt: Date.now(),
    url: plan?.scan?.url || location.href,
    aiUsage
  };

  return {
    ok: true,
    preview,
    aiUsage,
    aiUsed: aiUsage.used,
    aiFallbackReason: aiUsage.fallbackReason
  };
}


export function getPendingAutofillPreview() {
  const pending = appState.pendingAutofill;
  if (!pending?.plan) {
    return null;
  }
  return {
    createdAt: pending.createdAt,
    url: pending.url,
    preview: buildAutofillPreview(pending.plan, pending.autoFillIds)
  };
}


export async function confirmAutofillPreview(options = {}) {
  const pending = appState.pendingAutofill;
  if (!pending?.plan || !(pending.autoFillIds instanceof Set) || pending.autoFillIds.size === 0) {
    appState.pendingAutofill = null;
    return { ok: false, reason: "no pending preview" };
  }

  const hasExplicitSelection = Array.isArray(options.selectedCandidateIds);
  let confirmedIds = pending.autoFillIds;
  if (hasExplicitSelection) {
    confirmedIds = new Set(
      options.selectedCandidateIds
        .map((id) => String(id || ""))
        .filter((id) => id && pending.autoFillIds.has(id))
    );
    if (!confirmedIds.size) {
      return { ok: false, reason: "empty selected candidates" };
    }
  }

  appState.pendingAutofill = null;
  const runId = startAutofillRun("确认填写");
  if (!runId) {
    return { ok: false, reason: "busy" };
  }

  try {
    const fillResult = await applyAutofillPlan(pending.plan, confirmedIds, {
      runId,
      allowExpansion: !hasExplicitSelection
    });
    if (!fillResult?.ok) {
      return fillResult || { ok: false, reason: "fill failed" };
    }
    return {
      ...fillResult,
      aiUsage: pending.aiUsage
    };
  } finally {
    clearAutofillProgress();
  }
}
