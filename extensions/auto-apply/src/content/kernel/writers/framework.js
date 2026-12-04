import { PANEL_ID } from "../constants.js";
import { clickActionElement, getElementText, isVisible, normalizeText, sleep } from "../utils.js";
import { choiceTextMatches, closeActiveOverlay, closeOverlaysViaOutsideClick, datesDisplayEquivalent, formatDatePartsForPicker, getFieldValidationError, normalizeChoiceValue, normalizeDateValue, parseProfileDateParts } from "./common.js";
import { setNativeValue } from "./native.js";

// Generic framework-widget machinery shared by the non-antd component families
// (element-ui / arco / tdesign / ud-*). Each family supplies a `spec` describing
// its host/popup/option/readback selectors; the write flow mirrors the proven
// antd writer: close stale overlays, open popup, match option, click, readback.

export function getVisiblePopupsForSpec(spec) {
  return Array.from(document.querySelectorAll(spec.popupSelector))
    .filter((popup) => !spec.hiddenClass || !popup.classList.contains(spec.hiddenClass))
    .filter((popup) => !popup.closest(`#${PANEL_ID}`))
    .filter(isVisible);
}


export async function waitForSpecPopup(spec, before, timeoutMs = 1600, linkedId = "") {
  const deadline = Date.now() + timeoutMs;
  const previous = before instanceof Set ? before : new Set(getVisiblePopupsForSpec(spec));
  while (Date.now() < deadline) {
    const popups = getVisiblePopupsForSpec(spec);
    const fresh = popups.filter((popup) => !previous.has(popup));
    const linked = linkedId ? popups.find((item) => item.querySelector(`[id="${CSS.escape(linkedId)}"]`) || item.id === linkedId) : null;
    const popup = linked || fresh[fresh.length - 1] || (popups.length === 1 ? popups[0] : null);
    if (popup && popup.querySelector(spec.optionSelector)) {
      return popup;
    }
    await sleep(80);
  }
  return null;
}


export function listSpecOptions(popup, spec) {
  if (!popup) {
    return [];
  }
  return Array.from(popup.querySelectorAll(spec.optionSelector))
    .filter((option) => !spec.disabledOptionClass || !option.classList.contains(spec.disabledOptionClass))
    .filter((option) => !/disabled/.test(String(option.className || "")))
    .filter(isVisible);
}


export function readFrameworkSelected(host, spec) {
  for (const selector of spec.readbackSelectors || []) {
    const node = host.querySelector?.(selector);
    const text = normalizeText(node ? node.textContent : "", 120);
    if (text && !spec.placeholderPattern?.test(text)) {
      return text;
    }
  }
  const input = host.querySelector?.("input");
  const inputValue = normalizeText(input?.value || "", 120);
  if (inputValue && !spec.placeholderPattern?.test(inputValue)) {
    return inputValue;
  }
  return "";
}


export async function fillFrameworkDropdown(element, host, value, field, candidate, spec) {
  const target = normalizeChoiceValue(value, candidate?.fieldLabel || field?.label || "");
  if (!target) {
    return { ok: false, reason: "无资料值" };
  }

  const current = readFrameworkSelected(host, spec);
  if (current && choiceTextMatches(current, target)) {
    return { ok: true };
  }

  closeOverlaysViaOutsideClick();
  await sleep(80);
  const trigger = (spec.triggerSelector && host.querySelector?.(spec.triggerSelector)) || host;
  const linkedId =
    (host.querySelector?.("input[aria-controls]") || element)?.getAttribute?.("aria-controls") || "";
  clickActionElement(trigger);

  const popup = await waitForSpecPopup(spec, new Set(getVisiblePopupsForSpec(spec)), 1600, linkedId);
  if (!popup) {
    closeOverlaysViaOutsideClick();
    return { ok: false, reason: "选项面板未出现" };
  }

  const findMatch = () =>
    listSpecOptions(popup, spec).find(
      (option) =>
        choiceTextMatches(getElementText(option), target) ||
        choiceTextMatches(option.getAttribute("title") || option.getAttribute("aria-label") || "", target)
    );

  let matched = findMatch();
  if (!matched) {
    const searchInput =
      (spec.searchInputSelector && host.querySelector?.(spec.searchInputSelector)) ||
      (element instanceof HTMLInputElement ? element : null);
    if (searchInput) {
      setNativeValue(searchInput, target);
      await sleep(280);
      matched = findMatch();
    }
  }

  if (!matched) {
    closeActiveOverlay();
    return { ok: false, reason: `下拉中无匹配选项「${target}」` };
  }

  clickActionElement(matched);
  await sleep(220);

  const selected = readFrameworkSelected(host, spec);
  if (!selected) {
    return { ok: false, reason: "选择后控件无选中值" };
  }
  if (!choiceTextMatches(selected, target) && !choiceTextMatches(selected, getElementText(matched))) {
    return { ok: false, reason: `选中值「${selected}」与目标「${target}」不一致` };
  }
  const error = getFieldValidationError(element);
  if (error) {
    return { ok: false, reason: `选择后仍有校验错误：${error}` };
  }
  return { ok: true };
}


export function resolveFrameworkDateFormat(element, host, spec) {
  const explicit = [element?.getAttribute?.("data-format"), host?.getAttribute?.("data-format")]
    .map((value) => normalizeText(value, 20).toUpperCase())
    .find((value) => ["YYYY-MM-DD", "YYYY-MM", "YYYY"].includes(value));
  if (explicit) {
    return explicit;
  }

  const classText = `${element?.className || ""} ${host?.className || ""}`;
  if (/--month(?:range)?\b|monthrange|month-picker|picker-month/i.test(classText)) {
    return "YYYY-MM";
  }
  if (/--year\b|year-picker|picker-year/i.test(classText)) {
    return "YYYY";
  }

  const panel = spec?.panelSelector
    ? Array.from(document.querySelectorAll(spec.panelSelector)).filter(isVisible).pop()
    : null;
  const panelClass = String(panel?.className || "");
  if (panel?.querySelector?.(".el-month-table,[class*='month-table'],[class*='month-panel']") || /month-panel|monthrange/i.test(panelClass)) {
    return "YYYY-MM";
  }
  if (panel?.querySelector?.(".el-year-table,[class*='year-table'],[class*='year-panel']") || /year-panel/i.test(panelClass)) {
    return "YYYY";
  }

  const placeholder = normalizeText(element?.getAttribute?.("placeholder") || "", 60);
  if (/年月|月份|month/i.test(placeholder) && !/日期|日\b|day/i.test(placeholder)) {
    return "YYYY-MM";
  }
  return spec?.dateFormat || "YYYY-MM-DD";
}


export async function fillFrameworkDateInput(element, host, value, field, candidate, spec) {
  const parts = parseProfileDateParts(value);
  if (!parts.year && !parts.special) {
    return { ok: false, reason: `无法解析资料日期「${normalizeText(value, 60)}」` };
  }

  const input =
    (element instanceof HTMLInputElement ? element : null) ||
    host?.querySelector?.("input") ||
    null;

  const rangeInputs = host ? Array.from(host.querySelectorAll?.("input") || []) : [];
  const isRangeInput =
    rangeInputs.length >= 2 ||
    /daterange|monthrange|timerange|picker-range|range-picker/i.test(String(host?.className || ""));
  const ownRangeOpen =
    isRangeInput &&
    spec?.panelSelector &&
    Boolean(Array.from(document.querySelectorAll(spec.panelSelector)).filter(isVisible).length);

  let format = spec?.dateFormat || "YYYY-MM-DD";
  if (input) {
    // 区间双端连续填写时，第一个端点打开的面板就是当前控件的面板；
    // 不要在下一次写入前按“外部点击”把它关掉，否则受控区间组件可能重置未提交值。
    if (!ownRangeOpen) {
      closeOverlaysViaOutsideClick();
      await sleep(60);
    }
    input.focus();
    clickActionElement(input);
    await sleep(80);
    format = resolveFrameworkDateFormat(input, host, spec);
  }

  const formatted = parts.special === "present" ? normalizeDateValue(value) : formatDatePartsForPicker(parts, format);
  if (!formatted) {
    const need = format === "YYYY-MM-DD" ? "完整日期" : format === "YYYY-MM" ? "年月" : "年份";
    return { ok: false, reason: `控件需要${need}格式，资料值「${normalizeText(value, 60)}」精度不足，未擅自补造` };
  }

  if (input) {
    setNativeValue(input, formatted);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    input.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    await sleep(200);
    const rangeComplete = !isRangeInput || rangeInputs.every((rangeInput) => normalizeText(rangeInput.value || "", 80));
    if (rangeComplete) {
      closeActiveOverlay();
      await sleep(80);
    }

    const shown = normalizeText(input.value || "", 80);
    if (shown && (datesDisplayEquivalent(shown, formatted, format) || shown === formatted)) {
      const error = getFieldValidationError(element);
      return error ? { ok: false, reason: `填写后仍有校验错误：${error}` } : { ok: true };
    }
    if (shown) {
      return { ok: false, reason: `控件显示值「${shown}」与目标「${formatted}」不一致` };
    }
  }

  // 面板兜底：无法直接键入时退化为按显示值匹配面板单元格
  if (spec?.panelSelector && spec?.panelCellSelector) {
    const panel = Array.from(document.querySelectorAll(spec.panelSelector)).filter(isVisible).pop();
    if (panel) {
      const cell = Array.from(panel.querySelectorAll(spec.panelCellSelector))
        .filter(isVisible)
        .find((node) => {
          const title = normalizeText(node.getAttribute("title") || "", 40);
          return title && datesDisplayEquivalent(title, formatted, format);
        });
      if (cell) {
        clickActionElement(cell.querySelector?.("div,span") || cell);
        await sleep(160);
        const shown = normalizeText(input?.value || readFrameworkSelected(host, spec) || "", 80);
        if (shown) {
          return { ok: true };
        }
      }
    }
  }
  return { ok: false, reason: "日期未被控件接受（输入未提交）" };
}


export async function fillFrameworkCascader(element, host, value, field, candidate, spec) {
  // 层级选择（省市区/部门路径等）：按分隔值逐级点开匹配项
  const parts = normalizeText(value, 160)
    .split(/[\s/>·,，、-]+/)
    .map((part) => normalizeText(part, 40))
    .filter(Boolean);
  if (!parts.length) {
    return { ok: false, reason: "无资料值" };
  }

  const current = readFrameworkSelected(host, spec);
  if (current && parts.every((part) => current.includes(part) || choiceTextMatches(current, part))) {
    return { ok: true };
  }

  closeOverlaysViaOutsideClick();
  await sleep(80);
  clickActionElement((spec.triggerSelector && host.querySelector?.(spec.triggerSelector)) || host);
  await sleep(220);

  let matchedAny = false;
  for (const part of parts) {
    const popup = await waitForSpecPopup(spec, new Set(), 1200);
    const matched = listSpecOptions(popup, spec).find((option) => choiceTextMatches(getElementText(option), part));
    if (!matched) {
      return matchedAny
        ? { ok: true, warning: "层级选项部分匹配" }
        : { ok: false, reason: `层级选项中无「${part}」` };
    }
    clickActionElement(matched);
    matchedAny = true;
    await sleep(200);
  }

  const selected = readFrameworkSelected(host, spec);
  return selected ? { ok: true } : { ok: matchedAny };
}
