import { normalizeText } from "../utils.js";
import { closeActiveOverlay, closeOverlaysViaOutsideClick, getFieldValidationError } from "./common.js";
import { fillFrameworkCascader, fillFrameworkDateInput, fillFrameworkDropdown, readFrameworkSelected } from "./framework.js";

// Element UI (element-plus) writer — used by 北森 iTalentX pages.

const SELECT_SPEC = {
  popupSelector: ".el-select-dropdown,.el-select__popper,.el-popper.is-light",
  optionSelector: ".el-select-dropdown__item,.el-select__option",
  disabledOptionClass: "is-disabled",
  readbackSelectors: [".el-select__selected-item", ".el-select__placeholder", ".el-select-v2__placeholder", ".el-select__selected-item"],
  triggerSelector: ".el-select__wrapper,.el-input__inner,.el-select__caret",
  searchInputSelector: "input.el-input__inner",
  placeholderPattern: /请选择|please select/i
};

const DATE_SPEC = {
  dateFormat: "YYYY-MM-DD",
  panelSelector: ".el-picker-panel,.el-date-picker,.el-picker__popper",
  panelCellSelector: ".el-date-table td,.el-month-table td,.el-year-table td"
};

const CASCADER_SPEC = {
  popupSelector: ".el-cascader__dropdown,.el-cascader-panel,.el-popper",
  optionSelector: ".el-cascader-node,.el-cascader-menu__list .el-cascader-node",
  disabledOptionClass: "is-disabled",
  readbackSelectors: [".el-cascader__tags", ".el-input__inner"],
  triggerSelector: ".el-cascader,.el-input__inner",
  placeholderPattern: /请选择|please select/i
};


export const elementWriter = {
  id: "element",

  detect(element) {
    const host =
      element?.closest?.(".el-cascader") && { host: element.closest(".el-cascader"), kind: "cascader" } ||
      element?.closest?.(".el-date-editor,.el-picker__popper-wrap,.el-date-picker") && { host: element.closest(".el-date-editor,.el-date-picker"), kind: "date" } ||
      element?.closest?.(".el-select,.el-select-v2") && { host: element.closest(".el-select,.el-select-v2"), kind: "select" };
    return host || null;
  },

  async write(element, value, field, candidate, detected) {
    const kind = detected?.kind || "select";
    const host = detected?.host || element;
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
    const host = detected?.host || element?.closest?.(".el-select,.el-date-editor,.el-cascader") || element;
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
