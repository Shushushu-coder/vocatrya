import { normalizeText } from "../utils.js";
import { closeActiveOverlay, closeOverlaysViaOutsideClick, getFieldValidationError } from "./common.js";
import { fillFrameworkCascader, fillFrameworkDateInput, fillFrameworkDropdown, readFrameworkSelected } from "./framework.js";

// Universe Design (`ud-*` class prefix) + Formily writer — used by 飞书招聘
// (jobs.feishu.cn). Fields are wrapped by formily item containers carrying
// `[data-formily-field-id]`/`[data-form-field-id]` markers; the interactive
// widget itself uses `ud-select` / `ud-input` / `ud-picker` class names.

const SELECT_SPEC = {
  popupSelector: ".ud-select-dropdown,[class*='ud-select-dropdown'],[class*='ud-popup'],[class*='ud-select-options']",
  optionSelector: ".ud-option,[class*='ud-option'],[class*='ud-select-option'],[class*='ud-select-item']",
  disabledOptionClass: "ud-option-disabled",
  readbackSelectors: [".ud-select-selection-item", "[class*='ud-select-selection']", "[class*='ud-select-selector']"],
  triggerSelector: ".ud-select-selector,[class*='ud-select-selector'],.ud-select",
  searchInputSelector: "input[class*='ud-input'],input",
  placeholderPattern: /请选择|please select/i
};

const DATE_SPEC = {
  dateFormat: "YYYY-MM-DD",
  panelSelector: "[class*='ud-picker-panel'],[class*='ud-date-panel'],.ud-picker-panel",
  panelCellSelector: "[class*='ud-picker-cell'],[class*='ud-date-cell'],td"
};

const CASCADER_SPEC = {
  popupSelector: "[class*='ud-cascader-dropdown'],[class*='ud-popup'],.ud-cascader-panel",
  optionSelector: "[class*='ud-cascader-option'],[class*='ud-menu-item'],.ud-cascader-option",
  disabledOptionClass: "ud-option-disabled",
  readbackSelectors: ["[class*='ud-cascader-selection']", "[class*='ud-select-selection']"],
  triggerSelector: "[class*='ud-cascader'],.ud-cascader",
  placeholderPattern: /请选择|please select/i
};

const UD_HOST_SELECTOR =
  ".ud-select,[class*='ud-select'],.ud-picker,[class*='ud-picker'],.ud-date-picker,[class*='ud-date-picker'],.ud-cascader,[class*='ud-cascader']";


export const udWriter = {
  id: "ud",

  detect(element) {
    if (!element || typeof element.closest !== "function") {
      return null;
    }
    const unsupportedTree = element.closest(".ud-tree-select,[class*='ud-tree-select'],[class*='ud-select-tree']");
    if (unsupportedTree) {
      return { host: unsupportedTree, kind: "unsupported" };
    }
    const cascader = element.closest(".ud-cascader,[class*='ud-cascader']");
    if (cascader) {
      return { host: cascader, kind: "cascader" };
    }
    const picker = element.closest(".ud-picker,[class*='ud-picker'],.ud-date-picker,[class*='ud-date-picker']");
    if (picker) {
      return { host: picker, kind: "date" };
    }
    const selectCandidates = [];
    const closestSelect = element.closest(".ud-select,[class*='ud-select']");
    if (closestSelect) {
      selectCandidates.push(closestSelect);
    }
    let current = element;
    for (let depth = 0; current && depth < 6; depth += 1, current = current.parentElement) {
      if (current instanceof Element && current.matches(".ud-select,[class*='ud-select']")) {
        selectCandidates.push(current);
      }
    }
    const select = selectCandidates.find((candidate) =>
      candidate.matches(".ud-select") || !/selector|trigger|input|clear/i.test(String(candidate.className || ""))
    ) || selectCandidates[0];
    if (select) {
      return { host: select, kind: "select" };
    }
    // formily 字段容器内的 ud-* 控件：从字段容器向下解析宿主
    const formilyItem = element.closest("[data-formily-field-id],[data-form-field-id],.ud-formily-item,[class*='formily-item']");
    if (formilyItem) {
      const nested =
        formilyItem.querySelector(".ud-cascader,[class*='ud-cascader']") && { kind: "cascader" } ||
        formilyItem.querySelector(".ud-picker,[class*='ud-picker'],.ud-date-picker,[class*='ud-date-picker']") && { kind: "date" } ||
        formilyItem.querySelector(".ud-select,[class*='ud-select']") && { kind: "select" };
      if (nested && nested !== true) {
        const host =
          formilyItem.querySelector(".ud-cascader,[class*='ud-cascader']") ||
          formilyItem.querySelector(".ud-picker,[class*='ud-picker'],.ud-date-picker,[class*='ud-date-picker']") ||
          formilyItem.querySelector(".ud-select,[class*='ud-select']");
        return { host, kind: nested.kind };
      }
    }
    return null;
  },

  async write(element, value, field, candidate, detected) {
    const kind = detected?.kind || "select";
    const host = detected?.host || element;
    if (kind === "unsupported") {
      return { ok: false, reason: "ud tree-select 结构暂不支持，未写入，需人工填写" };
    }
    if (kind === "date") {
      return fillFrameworkDateInput(element, host, value, field, candidate, DATE_SPEC);
    }
    if (kind === "cascader") {
      return fillFrameworkCascader(element, host, value, field, candidate, CASCADER_SPEC);
    }
    return fillFrameworkDropdown(element, host, value, field, candidate, SELECT_SPEC);
  },

  readback(element, detected) {
    if (detected?.kind === "date" && element instanceof HTMLInputElement) {
      return normalizeText(element.value || "", 120);
    }
    const host = detected?.host || element?.closest?.(UD_HOST_SELECTOR) || element;
    const spec = detected?.kind === "cascader" ? CASCADER_SPEC : SELECT_SPEC;
    return readFrameworkSelected(host, spec);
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
