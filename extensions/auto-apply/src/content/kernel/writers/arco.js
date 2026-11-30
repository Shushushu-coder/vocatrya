import { getElementText } from "../utils.js";
import { closeActiveOverlay, closeOverlaysViaOutsideClick, getFieldValidationError } from "./common.js";
import { fillFrameworkCascader, fillFrameworkDateInput, fillFrameworkDropdown, readFrameworkSelected } from "./framework.js";

// Arco Design (ByteDance) writer.

const SELECT_SPEC = {
  popupSelector: ".arco-select-popup,.arco-trigger-popup,.arco-select-dropdown",
  optionSelector: ".arco-select-option,.arco-select-option-wrapper li",
  disabledOptionClass: "arco-select-option-disabled",
  readbackSelectors: [".arco-select-view-value", ".arco-select-view-single"],
  triggerSelector: ".arco-select-view,.arco-select-view-selector",
  searchInputSelector: "input.arco-select-view-input",
  placeholderPattern: /请选择|please select/i
};

const DATE_SPEC = {
  dateFormat: "YYYY-MM-DD",
  panelSelector: ".arco-picker-panel,.arco-picker-container",
  panelCellSelector: ".arco-picker-cell,.arco-picker-date-value"
};

const CASCADER_SPEC = {
  popupSelector: ".arco-cascader-popup,.arco-trigger-popup",
  optionSelector: ".arco-cascader-list-item,.arco-cascader-option",
  disabledOptionClass: "arco-cascader-list-item-disabled",
  readbackSelectors: [".arco-cascader-view-value", ".arco-select-view-value"],
  triggerSelector: ".arco-cascader,.arco-select-view",
  placeholderPattern: /请选择|please select/i
};


export const arcoWriter = {
  id: "arco",

  detect(element) {
    const host =
      element?.closest?.(".arco-cascader") && { host: element.closest(".arco-cascader"), kind: "cascader" } ||
      element?.closest?.(".arco-picker,.arco-picker-range") && { host: element.closest(".arco-picker,.arco-picker-range"), kind: "date" } ||
      element?.closest?.(".arco-select") && { host: element.closest(".arco-select"), kind: "select" };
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
    const host = detected?.host || element?.closest?.(".arco-select,.arco-picker,.arco-cascader") || element;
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
