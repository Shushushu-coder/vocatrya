import { findChoiceFieldContainer, findVisibleChoiceOptions, getVisibleChoicePopups, resolveChoicePopupRoots } from "../labels.js";
import { inferFieldLabel } from "../match.js";
import { getControlCurrentValue, getControlType } from "../scan.js";
import { clickActionElement, compactText, getElementText, normalizeText, sleep } from "../utils.js";
import { choiceTextMatches, closeActiveOverlay, closeOverlaysViaOutsideClick, getChoiceLabelText, getFieldValidationError, isChoiceControlChecked, normalizeChoiceLabel, normalizeChoiceValue } from "./common.js";



  export async function fillRoleChoice(element, value, field, candidate) {
    const role = element.getAttribute("role");
    const target = normalizeChoiceValue(value, candidate?.fieldLabel || field?.label || "");
    const root = findChoiceFieldContainer(element);
    const options = Array.from(root.querySelectorAll('[role="radio"],[role="checkbox"],label,button,[class*="radio"],[class*="checkbox"]'));
    const matched = options.find((option) => {
      const text = getElementText(option);
      return choiceTextMatches(text, target) || choiceTextMatches(option.getAttribute("aria-label") || "", target);
    });

    if (matched) {
      clickActionElement(matched);
      await sleep(160);
      if (isChoiceControlChecked(matched) || isChoiceControlChecked(element)) {
        return { ok: true };
      }
      return { ok: false, reason: "选项未被组件接受" };
    }

    if (role === "checkbox" && /^(是|yes|true|1|on)$/i.test(target)) {
      clickActionElement(element);
      await sleep(160);
      return isChoiceControlChecked(element)
        ? { ok: true }
        : { ok: false, reason: "勾选未被组件接受" };
    }

    if (role === "radio") {
      clickActionElement(element);
      await sleep(160);
      return isChoiceControlChecked(element)
        ? { ok: true }
        : { ok: false, reason: "选项未被组件接受" };
    }

    return { ok: false, reason: "no matching role choice found" };
  }


  export async function fillBooleanOrRadioChoice(element, value, field, candidate) {
    if (element instanceof HTMLInputElement && element.type === "checkbox") {
      setCheckboxOrRadio(element, value);
      await sleep(120);
      return isChoiceControlChecked(element)
        ? { ok: true }
        : { ok: false, reason: "勾选未被组件接受" };
    }

    if (!(element instanceof HTMLInputElement) || element.type !== "radio") {
      return { ok: false, reason: "unsupported choice field" };
    }

    const target = normalizeChoiceValue(value, candidate?.fieldLabel || field?.label || "");
    const group = element.name
      ? Array.from(document.querySelectorAll(`input[type="radio"][name="${CSS.escape(element.name)}"]`))
      : [element];
    let matched = null;

    for (const radio of group) {
      const radioLabel = normalizeChoiceLabel(getChoiceLabelText(radio));
      if (radioLabel && choiceTextMatches(radioLabel, target)) {
        matched = radio;
        break;
      }
    }

    if (!matched) {
      matched = group.find((radio) => String(radio.value || "").trim() === target || choiceTextMatches(radio.value || "", target)) || null;
    }

    if (!matched) {
      return { ok: false, reason: "no matching radio option" };
    }

    if (isChoiceControlChecked(matched)) {
      return { ok: true };
    }
    matched.click();
    matched.dispatchEvent(new Event("change", { bubbles: true }));
    await sleep(160);
    return isChoiceControlChecked(matched)
      ? { ok: true }
      : { ok: false, reason: "单选项未被组件接受" };
  }


  export async function tryFillCustomChoiceField(element, value, field) {
    const container = findChoiceFieldContainer(element);
    if (!container) {
      return { ok: false, reason: "no choice container found" };
    }

    container.scrollIntoView({ block: "center", inline: "nearest" });
    const popupsBefore = new Set(getVisibleChoicePopups());
    const resolveRoots = () => resolveChoicePopupRoots(element, container, popupsBefore);
    clickActionElement(element instanceof Element ? element : container);
    if (container !== element) {
      clickActionElement(container);
    }
    await sleep(220);

    const target = normalizeChoiceValue(value, inferFieldLabel(field));
    const hierarchicalResult = await tryFillHierarchicalChoiceOptions(value, target, resolveRoots);
    if (hierarchicalResult.ok) {
      return hierarchicalResult;
    }

    const options = findVisibleChoiceOptions(resolveRoots());
    const matched = options.find((option) => choiceTextMatches(getElementText(option), target) || choiceTextMatches(option.getAttribute("aria-label") || "", target));

    if (matched) {
      clickActionElement(matched);
      await sleep(120);
      return { ok: true };
    }

    const searchInput =
      element instanceof HTMLInputElement
        ? element
        : container.querySelector?.('input:not([type="hidden"]),textarea,[contenteditable="true"]');
    if (searchInput) {
      setNativeValue(searchInput, value);
      await sleep(160);
      const retryOptions = findVisibleChoiceOptions(resolveRoots());
      const retryMatched = retryOptions.find((option) => choiceTextMatches(getElementText(option), target) || choiceTextMatches(option.getAttribute("aria-label") || "", target));
      if (retryMatched) {
        clickActionElement(retryMatched);
        await sleep(120);
        return { ok: true };
      }
    }

    return { ok: false, reason: "no matching option found" };
  }


  export async function tryFillHierarchicalChoiceOptions(value, target, resolveRoots) {
    const parts = splitHierarchicalChoiceValue(value);
    if (parts.length < 2) {
      return { ok: false, reason: "not hierarchical" };
    }

    let matchedAny = false;
    for (const part of parts) {
      const options = findVisibleChoiceOptions(typeof resolveRoots === "function" ? resolveRoots() : []);
      const matched = options.find((option) => {
        const text = getElementText(option);
        return choiceTextMatches(text, part) || choiceTextMatches(text, target);
      });
      if (!matched) {
        return matchedAny ? { ok: true, warning: "hierarchical choice partially matched" } : { ok: false, reason: "no matching hierarchical option" };
      }

      clickActionElement(matched);
      matchedAny = true;
      await sleep(180);
    }

    return { ok: matchedAny };
  }


  export function splitHierarchicalChoiceValue(value) {
    const text = normalizeText(value, 120);
    if (!/(省|自治区|北京市|上海市|天津市|重庆市|市|区|县)/.test(text)) {
      return [];
    }

    const parts = text.match(/[^省市区县]+(?:省|市|区|县)|[^自治区]+自治区/g) || [];
    const normalized = parts.map((part) => normalizeText(part, 40)).filter(Boolean);
    return normalized.length >= 2 ? normalized : [];
  }


  export function setNativeValue(element, value) {
    const stringValue = value == null ? "" : String(value);
    const prototype =
      element instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : element instanceof HTMLSelectElement
          ? HTMLSelectElement.prototype
          : element instanceof HTMLInputElement
            ? HTMLInputElement.prototype
            : null;

    const descriptor = prototype ? Object.getOwnPropertyDescriptor(prototype, "value") : null;
    if (descriptor && descriptor.set) {
      descriptor.set.call(element, stringValue);
    } else {
      element.value = stringValue;
    }

    if (element.setAttribute && element instanceof HTMLInputElement) {
      element.setAttribute("value", stringValue);
    }
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    element.dispatchEvent(new Event("blur", { bubbles: true }));
  }


  export function setCheckboxOrRadio(element, value) {
    if (element instanceof HTMLInputElement && element.type === "radio") {
      const target = normalizeChoiceValue(value, getChoiceLabelText(element));
      const group = element.name ? Array.from(document.querySelectorAll(`input[type="radio"][name="${CSS.escape(element.name)}"]`)) : [element];
      const matched = group.find((radio) => choiceTextMatches(getChoiceLabelText(radio), target) || choiceTextMatches(radio.value || "", target));
      if (matched) {
        matched.click();
        matched.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return;
    }

    const normalized = String(value).trim().toLowerCase();
    const shouldCheck = ["true", "yes", "是", "1", "checked", "on"].includes(normalized);
    element.checked = shouldCheck;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }


  export function setSelectValue(element, value) {
    const stringValue = String(value || "").trim();
    const normalizedTarget = normalizeChoiceLabel(stringValue);
    const matchedOption = Array.from(element.options).find((option) => {
      const optionValue = normalizeText(option.value || "", 120);
      const optionLabel = normalizeText(option.textContent || "", 120);
      return (
        option.value === stringValue ||
        optionLabel === stringValue ||
        normalizeChoiceLabel(optionValue) === normalizedTarget ||
        normalizeChoiceLabel(optionLabel) === normalizedTarget ||
        optionLabel.includes(stringValue) ||
        stringValue.includes(optionLabel)
      );
    });

    if (matchedOption) {
      setNativeValue(element, matchedOption.value);
      return true;
    }

    setNativeValue(element, stringValue);
    return false;
  }


  export function setContentEditableValue(element, value) {
    element.focus();
    element.textContent = value == null ? "" : String(value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    element.dispatchEvent(new Event("blur", { bubbles: true }));
  }


// Native-control tail path extracted from fillElementSmart — plain inputs,
// textareas, <select>, contenteditable, checkbox/radio groups and the generic
// custom-choice fallback. Framework widgets are claimed by the registry first.
export async function fillNativeField(element, value, field, candidate) {
  const type = getControlType(element);
  const text = compactText([candidate?.fieldLabel, field?.nearbyText, field?.placeholder, field?.name, field?.id, field?.section].join(" "));
  const isChoiceField = candidate?.writeMode === "choice" || /选择|请选择|下拉|选择项|单选/.test(text);

  if (element instanceof HTMLInputElement && ["checkbox", "radio"].includes(element.type)) {
    return fillBooleanOrRadioChoice(element, value, field, candidate);
  }

  if (element.getAttribute("role") === "radio" || element.getAttribute("role") === "checkbox") {
    return fillRoleChoice(element, value, field, candidate);
  }

  if (type === "combobox") {
    const choiceResult = await tryFillCustomChoiceField(element, value, field);
    if (choiceResult.ok) {
      const verified = getControlCurrentValue(element) || normalizeText(element.value || "", 120);
      return verified ? choiceResult : { ok: false, reason: "选择未被组件接受" };
    }
    return { ok: false, reason: choiceResult.reason || "下拉中未匹配到选项" };
  }

  if (element instanceof HTMLSelectElement) {
    const matched = setSelectValue(element, value);
    await sleep(60);
    const selected = normalizeText(element.options?.[element.selectedIndex]?.textContent || "", 120);
    if (matched && element.value && selected) {
      return { ok: true };
    }
    return { ok: false, reason: matched ? "值未被控件接受" : `下拉中无匹配选项「${normalizeText(value, 60)}」` };
  }

  if (element.isContentEditable) {
    setContentEditableValue(element, value);
    await sleep(60);
    return normalizeText(element.textContent || "", 200)
      ? { ok: true }
      : { ok: false, reason: "值未被控件接受" };
  }

  if (isChoiceField) {
    const choiceResult = await tryFillCustomChoiceField(element, value, field);
    if (choiceResult.ok) {
      return choiceResult;
    }
  }

  element.focus();
  setNativeValue(element, value);
  await sleep(60);
  return normalizeText(element.value || "", 260)
    ? { ok: true }
    : { ok: false, reason: "值未被控件接受" };
}


export const nativeWriter = {
  id: "native",

  detect(element) {
    return element ? { host: element, kind: "native" } : null;
  },

  async write(element, value, field, candidate) {
    return fillNativeField(element, value, field, candidate);
  },

  readback(element) {
    return getControlCurrentValue(element) || normalizeText(element?.value || element?.textContent || "", 200);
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