import { appState } from "../state.js";
import { clickActionElement, isVisible, normalizeText } from "./utils.js";
import { closeOverlaysViaOutsideClick } from "./writers/common.js";
import { detectFrameworkWriter, getWriterById } from "./writers/index.js";
import { setNativeValue, setSelectValue } from "./writers/native.js";

// Write-before snapshot journal. Every write that applyAutofillPlan performs is
// preceded by a snapshot of the control's original value/checked state so a
// later OJAF_UNDO_AUTOFILL can restore it — for the latest run or for an
// explicit list of fieldIds. Journal lives only in page memory; it never
// leaves the content script.

const MAX_JOURNALS = 8;
const CLEAR_BUTTON_SELECTOR =
  ".ant-select-clear,.el-select__caret.is-reverse,.el-input__clear,[class*='select-clear'],[class*='ud-clear'],[class*='arco-icon-close'],.t-input__clear,[aria-label*='清除'],[aria-label*='清空'],[aria-label*='clear' i]";


export function createAutofillJournal(runId) {
  const store = appState.journals instanceof Map ? appState.journals : (appState.journals = new Map());
  const journal = {
    id: `ojaf-journal-${runId || Date.now()}`,
    runId: Number(runId || 0),
    createdAt: Date.now(),
    entries: []
  };
  store.set(journal.runId || journal.id, journal);
  while (store.size > MAX_JOURNALS) {
    store.delete(store.keys().next().value);
  }
  return journal;
}


export function getAutofillJournal(runId) {
  const store = appState.journals instanceof Map ? appState.journals : null;
  return store?.get(Number(runId || 0)) || null;
}


export function getLatestAutofillJournal() {
  const store = appState.journals instanceof Map ? appState.journals : null;
  if (!store || !store.size) {
    return null;
  }
  let latest = null;
  for (const journal of store.values()) {
    if (!latest || journal.createdAt > latest.createdAt) {
      latest = journal;
    }
  }
  return latest;
}


function describeWriteElement(element, detected) {
  if (detected) {
    return { kind: "framework", writerId: detected.writer?.id || "" };
  }
  if (element instanceof HTMLInputElement && element.type === "checkbox") {
    return { kind: "checkbox", writerId: "native" };
  }
  if (element instanceof HTMLInputElement && element.type === "radio") {
    return { kind: "radio", writerId: "native" };
  }
  if (element instanceof HTMLSelectElement) {
    return { kind: "select", writerId: "native" };
  }
  if (element?.isContentEditable) {
    return { kind: "contenteditable", writerId: "native" };
  }
  if (element?.getAttribute?.("role") === "radio" || element?.getAttribute?.("role") === "checkbox") {
    return { kind: "rolechoice", writerId: "native" };
  }
  return { kind: "input", writerId: "native" };
}


function snapshotRadioGroup(element) {
  if (!(element instanceof HTMLInputElement) || element.type !== "radio" || !element.name) {
    return null;
  }
  const group = Array.from(
    document.querySelectorAll(`input[type="radio"][name="${CSS.escape(element.name)}"]`)
  );
  const checked = group.find((radio) => radio.checked);
  return checked
    ? { name: element.name, value: checked.value || "", text: normalizeText(checked.closest("label")?.textContent || "", 80) }
    : { name: element.name, value: "", text: "" };
}


export function snapshotJournalEntry(journal, candidate, element) {
  const detected = detectFrameworkWriter(element, candidate?.field, candidate);
  const { kind, writerId } = describeWriteElement(element, detected);
  const entry = {
    candidateId: candidate?.id || "",
    fieldId: candidate?.field?.fieldId || candidate?.fieldId || "",
    label: candidate?.fieldLabel || candidate?.sourceLabel || candidate?.id || "",
    kind,
    writerId,
    element,
    host: detected?.host || null,
    detectedKind: detected?.kind || "",
    previousValue: "",
    previousChecked: false,
    previousRadio: null,
    appliedValue: "",
    ok: false,
    undone: false,
    undoNote: ""
  };

  try {
    if (kind === "radio") {
      entry.previousChecked = Boolean(element.checked);
      entry.previousRadio = snapshotRadioGroup(element);
      entry.previousValue = entry.previousRadio?.value || "";
    } else if (kind === "checkbox" || kind === "rolechoice") {
      entry.previousChecked = Boolean(element.checked || element.getAttribute("aria-checked") === "true");
      entry.previousValue = entry.previousChecked ? "checked" : "";
    } else if (kind === "select") {
      entry.previousValue = normalizeText(element.value || element.options?.[element.selectedIndex]?.textContent || "", 200);
    } else if (kind === "contenteditable") {
      entry.previousValue = element.textContent ?? "";
    } else if (kind === "framework" && detected?.writer) {
      entry.previousValue = normalizeText(detected.writer.readback?.(element, detected) || "", 200);
    } else {
      entry.previousValue = element.value ?? "";
    }
  } catch {
    entry.previousValue = entry.previousValue || "";
  }

  journal.entries.push(entry);
  return entry;
}


export function recordJournalResult(entry, fillResult, element) {
  entry.ok = Boolean(fillResult?.ok);
  try {
    if (entry.kind === "framework" && entry.writerId) {
      const writer = getWriterById(entry.writerId);
      entry.appliedValue = normalizeText(writer?.readback?.(element, { host: entry.host, kind: entry.detectedKind }) || "", 200);
    } else if (entry.kind === "contenteditable") {
      entry.appliedValue = normalizeText(element?.textContent || "", 200);
    } else if (entry.kind === "checkbox" || entry.kind === "radio" || entry.kind === "rolechoice") {
      entry.appliedValue = element?.checked || element?.getAttribute?.("aria-checked") === "true" ? "checked" : "";
    } else {
      entry.appliedValue = normalizeText(element?.value || "", 200);
    }
  } catch {
    entry.appliedValue = entry.appliedValue || "";
  }
  return entry;
}


function clickClearControl(entry) {
  const host = entry.host || entry.element;
  const clear = host?.querySelector?.(CLEAR_BUTTON_SELECTOR);
  if (clear && isVisible(clear)) {
    clickActionElement(clear);
    return true;
  }
  return false;
}


function clearFrameworkInputValue(entry, writer) {
  const host = entry.host || entry.element;
  const input =
    (entry.element instanceof HTMLInputElement ? entry.element : null) ||
    host?.querySelector?.("input") ||
    null;
  if (!input) {
    return false;
  }
  input.focus();
  setNativeValue(input, "");
  const readback = normalizeText(
    writer?.readback?.(entry.element, { host: entry.host, kind: entry.detectedKind }) || "",
    160
  );
  return !readback;
}


export async function restoreJournalEntry(entry) {
  const element = entry.element;
  if (!element || !(element instanceof Element) || !element.isConnected) {
    return { restored: false, reason: "元素已失效" };
  }

  try {
    switch (entry.kind) {
      case "checkbox": {
        element.checked = Boolean(entry.previousChecked);
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
        return { restored: true };
      }
      case "radio": {
        const prev = entry.previousRadio;
        if (!prev || !prev.value) {
          return { restored: false, reason: "单选组原本未选中，已保留当前选择（单选无法取消）" };
        }
        const group = Array.from(
          document.querySelectorAll(`input[type="radio"][name="${CSS.escape(prev.name)}"]`)
        );
        const target = group.find(
          (radio) => radio.value === prev.value || normalizeText(radio.closest("label")?.textContent || "", 80) === prev.text
        );
        if (!target) {
          return { restored: false, reason: "原选中项已不存在" };
        }
        target.checked = true;
        target.dispatchEvent(new Event("input", { bubbles: true }));
        target.dispatchEvent(new Event("change", { bubbles: true }));
        return { restored: true };
      }
      case "rolechoice": {
        // role=radio/checkbox 无法可靠反写状态，提示人工核对
        return { restored: false, reason: "自定义选项控件需人工核对还原" };
      }
      case "select": {
        setSelectValue(element, entry.previousValue);
        return { restored: true };
      }
      case "contenteditable": {
        element.focus();
        element.textContent = entry.previousValue;
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
        element.dispatchEvent(new Event("blur", { bubbles: true }));
        return { restored: true };
      }
      case "framework": {
        const writer = getWriterById(entry.writerId);
        if (!writer) {
          return { restored: false, reason: "找不到原写手" };
        }
        if (entry.previousValue) {
          const res = await writer.write(element, entry.previousValue, null, null, {
            host: entry.host,
            kind: entry.detectedKind
          });
          writer.closeOverlay?.();
          if (res?.ok) {
            return { restored: true };
          }
          return { restored: false, reason: res?.reason || "原值写回失败" };
        }
        // 原值为空：优先点清空钮；无清空钮的日期/输入型框架控件则清空可见输入并回读核验。
        if (clickClearControl(entry)) {
          return { restored: true };
        }
        if (clearFrameworkInputValue(entry, writer)) {
          return { restored: true };
        }
        const res = await writer.write(element, "", null, null, {
          host: entry.host,
          kind: entry.detectedKind
        });
        writer.closeOverlay?.();
        return res?.ok
          ? { restored: true }
          : { restored: false, reason: "清空失败，需人工核对" };
      }
      default: {
        setNativeValue(element, entry.previousValue);
        return { restored: true };
      }
    }
  } catch (error) {
    return { restored: false, reason: normalizeText(error?.message || error, 120) || "还原失败" };
  }
}


// Restores every successful, not-yet-undone journal entry — optionally scoped
// to an explicit fieldIds list. Returns counts plus per-entry notes.
export async function undoAutofillJournal(journal, options = {}) {
  const fieldIds = Array.isArray(options.fieldIds) && options.fieldIds.length ? new Set(options.fieldIds) : null;
  const targets = (journal?.entries || []).filter(
    (entry) => entry.ok && !entry.undone && (!fieldIds || fieldIds.has(entry.fieldId))
  );
  const result = { runId: journal?.runId || 0, attempted: targets.length, restored: 0, skipped: 0, notes: [] };

  for (const entry of targets) {
    const res = await restoreJournalEntry(entry);
    entry.undone = Boolean(res.restored);
    entry.undoNote = res.reason || "";
    if (res.restored) {
      result.restored += 1;
    } else {
      result.skipped += 1;
      result.notes.push(`${entry.label || entry.fieldId || entry.candidateId}: ${res.reason || "未能还原"}`);
    }
  }
  closeOverlaysViaOutsideClick();
  return result;
}


export async function undoLatestAutofill(options = {}) {
  const journal = options.runId != null ? getAutofillJournal(options.runId) : getLatestAutofillJournal();
  if (!journal) {
    return { ok: false, reason: "没有可撤销的填写记录" };
  }
  const result = await undoAutofillJournal(journal, options);
  return { ok: true, journalId: journal.id, runId: journal.runId, ...result };
}
