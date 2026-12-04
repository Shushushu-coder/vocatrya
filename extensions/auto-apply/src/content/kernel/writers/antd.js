import { PANEL_ID } from "../constants.js";
import { clickActionElement, getElementText, isVisible, normalizeMatchKey, normalizeText, sleep } from "../utils.js";
import { choiceTextMatches, closeActiveOverlay, closeOverlaysViaOutsideClick, datesDisplayEquivalent, formatDatePartsForPicker, getFieldValidationError, normalizeChoiceValue, normalizeDateValue, parseProfileDateParts } from "./common.js";
import { setNativeValue } from "./native.js";



  export function findLatestPickerPanel() {
    const candidates = Array.from(
      document.querySelectorAll(".ant-picker-dropdown:not(.ant-picker-dropdown-hidden) [class*='-panel'],.ant-picker-panel-container [class*='-panel']")
    ).filter((panel) => !panel.closest(`#${PANEL_ID}`) && isVisible(panel));
    return (
      candidates.find((panel) => /-(date|month|year|week|quarter|decade|time|datetime)-panel/.test(String(panel.className || ""))) ||
      candidates[0] ||
      null
    );
  }


  export async function detectAntdPickerFormat() {
    for (let i = 0; i < 12; i += 1) {
      const panel = findLatestPickerPanel();
      if (panel) {
        const cls = String(panel.className || "");
        if (/month-panel/.test(cls)) {
          return "YYYY-MM";
        }
        if (/quarter-panel/.test(cls)) {
          return "YYYY-Q";
        }
        if (/year-panel|decade-panel/.test(cls)) {
          return "YYYY";
        }
        return "YYYY-MM-DD";
      }
      await sleep(90);
    }
    return "";
  }


  export async function commitDateViaPanel(formatted, format) {
    const panel = findLatestPickerPanel();
    if (!panel) {
      return false;
    }
    const cells = Array.from(panel.querySelectorAll(".ant-picker-cell"))
      .filter((cell) => !cell.classList.contains("ant-picker-cell-disabled"))
      .filter(isVisible);
    const monthText = format === "YYYY-Q" ? formatted.replace("-Q", "Q") : "";
    const matched = cells.find((cell) => {
      const title = normalizeText(cell.getAttribute("title") || "", 40);
      if (title && title === formatted) {
        return true;
      }
      const text = normalizeMatchKey(cell.textContent || "");
      if (!text) {
        return false;
      }
      if (format === "YYYY") {
        return text === normalizeMatchKey(formatted);
      }
      if (format === "YYYY-Q") {
        return monthText && text === normalizeMatchKey(monthText);
      }
      if (format === "YYYY-MM") {
        return Number(text.replace(/月/g, "")) === Number(formatted.split("-")[1]);
      }
      return Number(text) === Number(formatted.split("-")[2]);
    });
    if (!matched) {
      return false;
    }
    clickActionElement(matched.querySelector(".ant-picker-cell-inner") || matched);
    await sleep(120);
    return true;
  }


  export async function fillFrameworkDateField(element, pickerHost, value, field, candidate) {
    const parts = parseProfileDateParts(value);
    if (!parts.year && !parts.special) {
      return { ok: false, reason: `无法解析资料日期「${normalizeText(value, 60)}」` };
    }

    let format = "";
    if (pickerHost) {
      const isRangeInput = Boolean(element.closest?.(".ant-picker-range"));
      const ownRangeOpen =
        isRangeInput &&
        Boolean(document.querySelector(".ant-picker-dropdown:not(.ant-picker-dropdown-hidden)"));
      if (!ownRangeOpen) {
        // 关闭其他控件残留的浮层，避免点击被消耗或识别到错误面板
        closeOverlaysViaOutsideClick();
        await sleep(90);
      }
      element.focus();
      clickActionElement(element);
      format = await detectAntdPickerFormat();
      if (!format) {
        closeActiveOverlay();
        return { ok: false, reason: "日期面板未出现，无法识别控件格式" };
      }
    } else if (element instanceof HTMLInputElement && element.type === "date") {
      format = "YYYY-MM-DD";
    } else {
      // 非框架文本日期输入：按资料值规范化写入并回读
      const normalized = normalizeDateValue(value);
      element.focus();
      setNativeValue(element, normalized);
      await sleep(80);
      return normalizeText(element.value || "", 80)
        ? { ok: true }
        : { ok: false, reason: "日期值未被控件接受" };
    }

    const formatted = formatDatePartsForPicker(parts, format);
    if (!formatted) {
      closeActiveOverlay();
      const need = format === "YYYY-MM-DD" ? "完整日期" : format === "YYYY-MM" ? "年月" : "年份";
      return {
        ok: false,
        reason: `控件需要${need}格式，资料值「${normalizeText(value, 60)}」精度不足，未擅自补造`
      };
    }

    const isRangeInput = Boolean(element.closest?.(".ant-picker-range"));

    setNativeValue(element, formatted);
    element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    element.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    await sleep(240);

    const inputAccepted = () =>
      Boolean(element.value) &&
      element.getAttribute("aria-invalid") !== "true" &&
      datesDisplayEquivalent(element.value, formatted, format);
    let accepted = inputAccepted();
    if (!accepted) {
      // 兜底：直接从面板点选目标单元格
      if (await commitDateViaPanel(formatted, format)) {
        await sleep(160);
        accepted = inputAccepted();
      }
    }
    if (!isRangeInput) {
      // 单值选择器提交已结束，关闭面板安全；区间选择器在双端齐全前 blur 会整体重置
      closeActiveOverlay();
      await sleep(80);
    }

    const finalValue = normalizeText(element.value || "", 80);
    if (!finalValue) {
      if (isRangeInput) {
        closeActiveOverlay();
      }
      return { ok: false, reason: "日期未被控件接受（输入未提交）" };
    }
    if (!inputAccepted()) {
      if (isRangeInput) {
        closeActiveOverlay();
      }
      return { ok: false, reason: element.getAttribute("aria-invalid") === "true"
        ? "日期被控件标记无效"
        : `控件显示值「${finalValue}」与目标「${formatted}」不一致` };
    }
    const error = getFieldValidationError(element);
    if (error) {
      return { ok: false, reason: `填写后仍有校验错误：${error}` };
    }
    return { ok: true };
  }


  export function getVisibleAntdSelectDropdowns() {
    return Array.from(document.querySelectorAll(".ant-select-dropdown"))
      .filter((dropdown) => !dropdown.classList.contains("ant-select-dropdown-hidden"))
      .filter((dropdown) => !dropdown.closest(`#${PANEL_ID}`))
      .filter(isVisible);
  }


  export async function waitForAntdDropdown(before, timeoutMs = 1600, linkedId = "") {
    const deadline = Date.now() + timeoutMs;
    const previous = before instanceof Set ? before : new Set(getVisibleAntdSelectDropdowns());
    while (Date.now() < deadline) {
      const dropdowns = getVisibleAntdSelectDropdowns();
      const fresh = dropdowns.filter((dropdown) => !previous.has(dropdown));
      const linked = linkedId ? dropdowns.find((item) => item.querySelector(`[id="${CSS.escape(linkedId)}"]`)) : null;
      // 优先本控件 aria-controls 指向的浮层；其次新出现的；最后仅当页面只有唯一可见浮层时才沿用，避免取到其他下拉
      const dropdown = linked || fresh[fresh.length - 1] || (dropdowns.length === 1 ? dropdowns[0] : null);
      if (dropdown && dropdown.querySelector(".ant-select-item-option")) {
        return dropdown;
      }
      await sleep(80);
    }
    return null;
  }


  export async function fillAntdSelect(element, selectHost, value, field, candidate) {
    const target = normalizeChoiceValue(value, candidate?.fieldLabel || field?.label || "");
    if (!target) {
      return { ok: false, reason: "无资料值" };
    }

    const readSelected = () =>
      normalizeText(
        selectHost.querySelector(".ant-select-selection-item")?.textContent || "",
        120
      );

    const current = readSelected();
    if (current && choiceTextMatches(current, target)) {
      return { ok: true };
    }

    // 关闭上一个控件残留的浮层，再打开本控件的下拉
    closeOverlaysViaOutsideClick();
    await sleep(80);
    const selector = selectHost.querySelector(".ant-select-selector") || selectHost;
    clickActionElement(selector);

    const dropdown = await waitForAntdDropdown(
      new Set(getVisibleAntdSelectDropdowns()),
      1600,
      (selectHost.querySelector("input[aria-controls]") || element)?.getAttribute?.("aria-controls") || ""
    );
    if (!dropdown) {
      closeOverlaysViaOutsideClick();
      return { ok: false, reason: "选项面板未出现" };
    }

    const findMatch = () =>
      Array.from(dropdown.querySelectorAll(".ant-select-item-option"))
        .filter((option) => !option.classList.contains("ant-select-item-option-disabled"))
        .filter(isVisible)
        .find(
          (option) =>
            choiceTextMatches(getElementText(option), target) ||
            choiceTextMatches(option.getAttribute("title") || option.getAttribute("aria-label") || "", target)
        );

    let matched = findMatch();
    if (!matched) {
      const searchInput =
        selectHost.querySelector("input.ant-select-selection-search-input") ||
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

    const selected = readSelected();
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


export const antdWriter = {
  id: "antd",

  detect(element, field, candidate) {
    const selectHost = element?.closest?.(".ant-select");
    if (selectHost) {
      return { host: selectHost, kind: "select" };
    }
    const pickerHost = element?.closest?.(".ant-picker");
    if (pickerHost) {
      return { host: pickerHost, kind: "date" };
    }
    // 标签判定为日期的字段沿用框架日期写入路径（含原生 date 输入回落）
    if (candidate?.writeMode === "date") {
      return { host: null, kind: "date" };
    }
    return null;
  },

  async write(element, value, field, candidate, detected) {
    if (detected?.kind === "date") {
      return fillFrameworkDateField(element, detected.host, value, field, candidate);
    }
    return fillAntdSelect(element, detected.host, value, field, candidate);
  },

  readback(element, detected) {
    const host = detected?.host || element?.closest?.(".ant-select,.ant-picker") || element;
    const text = normalizeText(
      host.querySelector?.(".ant-select-selection-item")?.textContent || element?.value || "",
      120
    );
    return /^(请选择|please select)$/i.test(text) ? "" : text;
  },

  validate(element) {
    const error = getFieldValidationError(element);
    return error ? { ok: false, reason: error } : { ok: true };
  },

  closeOverlay() {
    closeOverlaysViaOutsideClick();
    closeActiveOverlay();
  }
};