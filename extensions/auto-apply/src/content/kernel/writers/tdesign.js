import { getElementText } from "../utils.js";
import { closeActiveOverlay, closeOverlaysViaOutsideClick, getFieldValidationError } from "./common.js";
import { fillFrameworkCascader, fillFrameworkDateInput, fillFrameworkDropdown, readFrameworkSelected } from "./framework.js";

// TDesign writer.

const SELECT_SPEC = {
  popupSelector: ".t-select__list,.t-popup,.t-select-popup",
  optionSelector: ".t-select-option,.t-option,.t-select-option-group li",
  disabledOptionClass: "t-is-disabled",
  readbackSelectors: [".t-select__single", ".t-input__inner", ".t-select-input"],
  triggerSelector: ".t-select__wrap,.t-input,.t-select-input",
  searchInputSelector: "input.t-input__inner",
  placeholderPattern: /请选择|please select/i
};

const DATE_SPEC = {
  dateFormat: "YYYY-MM-DD",
  panelSelector: ".t-date-picker__panel,.t-popup",
  panelCellSelector: ".t-date-picker__cell,.t-date-picker__body td"
};

const CASCADER_SPEC = {
  popupSelector: ".t-cascader__panel,.t-popup",
  optionSelector: ".t-cascader__item,.t-cascader-item",
  disabledOptionClass: "t-is-disabled",
  readbackSelectors: [".t-cascader__single", ".t-input__inner"],
  triggerSelector: ".t-cascader,.t-input",
  placeholderPattern: /请选择|please select/i
};


export const tdesignWriter = {
  id: "tdesign",

  detect(element) {
    const host =
      element?.closest?.(".t-cascader") && { host: element.closest(".t-cascader"), kind: "cascader" } ||
      element?.closest?.(".t-date-picker,.t-picker") && { host: element.closest(".t-date-picker,.t-picker"), kind: "date" } ||
      element?.closest?.(".t-select") && { host: element.closest(".t-select"), kind: "select" };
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
    const host = detected?.host || element?.closest?.(".t-select,.t-date-picker,.t-cascader") || element;
    const spec = detected?.kind === "cascader" ? CASCADER_SPEC : SELECT_SPEC;
    const text = readFrameworkSelected(host, spec);
    return text || getElementText(host);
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
