import { detectSiteAdapter, getActiveSiteAdapter, getAdapterActionLabels } from "./adapters.js";
import { CONTROL_SELECTOR, EDIT_ATTEMPT_ATTR, FIELD_ATTR, MAX_EDIT_EXPANSIONS, PANEL_ID } from "./constants.js";
import { extractFieldContainerLabel, getAdapterLabelText, getAriaLabelText, getDataAttributeLabelText, getLabelByFor, getNearbyText, getOptions, getRepeatGroupLabelText, getSectionText, getWrappingLabel, improveFieldLabel, isGenericFieldLabel, isOptionOnlyLabel, normalizeFieldLabelText } from "./labels.js";
import { getFieldRepeatGroupId, getOrCreateFieldId, resetRepeatItemCaches } from "./repeatGroups.js";
import { clickActionElement, getTextWithoutControls, isActionControl, isVisible, normalizeMatchKey, normalizeText, sleep, textMatchScore } from "./utils.js";
import { getChoiceLabelText } from "./writers/common.js";
import { appState } from "../state.js";



  export function getControlType(element) {
    if (element instanceof HTMLTextAreaElement) {
      return "textarea";
    }

    if (element instanceof HTMLSelectElement) {
      return "select";
    }

    if (element.isContentEditable) {
      return "contenteditable";
    }

    const role = element.getAttribute("role");
    if (role === "combobox") {
      return "combobox";
    }
    if (role === "radio") {
      return "radio";
    }
    if (role === "checkbox") {
      return "checkbox";
    }

    if (element instanceof HTMLInputElement) {
      return element.type || "text";
    }

    return role || "text";
  }


  export function getControlCurrentValue(element) {
    if (!element) {
      return "";
    }

    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) {
      if (element instanceof HTMLInputElement && ["checkbox", "radio"].includes(element.type)) {
        return element.checked ? getChoiceLabelText(element) || "checked" : "";
      }
      if (!isVisible(element)) {
        const host = getFrameworkHiddenControlHost(element);
        if (host) {
          const selected = normalizeText(
            host.querySelector(
              ".ant-select-selection-item,.el-select__selected-item,.arco-select-view-value,[class*='selection-item'],[class*='view-value']"
            )?.textContent || "",
            260
          );
          if (selected) {
            return selected;
          }
        }
      }
      return normalizeText(element.value || "", 260);
    }

    if (element.isContentEditable) {
      return normalizeText(element.textContent || "", 260);
    }

    return "";
  }


  export function hasMeaningfulControlValue(element, label, currentValue) {
    const value = normalizeText(currentValue, 120);
    if (!value || /^(请选择|请先选择|无数据|undefined|null)$/i.test(value)) {
      return false;
    }

    const labelKey = normalizeMatchKey(label);
    if (
      element instanceof HTMLInputElement &&
      (element.type === "number" || element.getAttribute("role") === "spinbutton") &&
      /^(0|1|0\.0+|1\.0+)$/.test(value) &&
      /身高|体重|收入|薪资|年薪/.test(labelKey)
    ) {
      return false;
    }

    return true;
  }


  export function getDateRangeEndIndex(element) {
    if (!element || !(element instanceof HTMLInputElement)) {
      return -1;
    }

    const rangeRoot = element.closest?.(
      ".ant-picker-range,.el-date-editor--daterange,.el-date-editor--timerange,.arco-picker-range,[class*='range-picker'],[class*='RangePicker'],[class*='rangePicker']"
    );
    if (!rangeRoot) {
      return -1;
    }

    const inputs = Array.from(rangeRoot.querySelectorAll("input")).filter(
      (input) => input.type !== "hidden" && input.getAttribute("aria-hidden") !== "true"
    );
    const index = inputs.indexOf(element);
    return index === 0 || index === 1 ? index : -1;
  }


  export function buildFieldMeta(element) {
    const adapter = getActiveSiteAdapter();
    const type = getControlType(element);
    const canFill = !element.disabled && type !== "file";
    const rawLabel = normalizeText(
      getLabelByFor(element) ||
        getDataAttributeLabelText(element) ||
        getAdapterLabelText(element) ||
        getWrappingLabel(element) ||
        getAriaLabelText(element)
    );
    const nearbyText = getNearbyText(element);
    let label = improveFieldLabel(element, rawLabel, nearbyText);
    if (
      element instanceof HTMLInputElement &&
      ["radio", "checkbox"].includes(element.type) &&
      isOptionOnlyLabel(label)
    ) {
      // 选项标签（是/否/男/女）不是字段问题本身，回退到表单项标签
      const formItem = element.closest(".ant-form-item,.el-form-item,[class*='form-item'],[class*='formItem']");
      const itemLabel = normalizeFieldLabelText(
        formItem?.querySelector(".ant-form-item-label,.el-form-item__label,label,[class*='label']")?.textContent ||
          extractFieldContainerLabel(formItem) ||
          ""
      );
      if (itemLabel && !isOptionOnlyLabel(itemLabel) && !isGenericFieldLabel(itemLabel)) {
        label = itemLabel;
      }
    }
    const dateRangeEnd = getDateRangeEndIndex(element);
    const rangeLabelKey = normalizeMatchKey(label);
    const genericRangeLabel =
      !rangeLabelKey ||
      isGenericFieldLabel(label) ||
      /^(起止时间|起止日期|时间段|时间范围|时间|日期|期限|期间|起止年月|开始至结束|starttoend|startend|fromto)$/i.test(rangeLabelKey);
    if (dateRangeEnd >= 0 || genericRangeLabel) {
      const placeholder = normalizeText(element.getAttribute("placeholder"), 80);
      const placeholderEnd = /开始|起始|入学|入职|from|start/i.test(placeholder)
        ? 0
        : /结束|截止|毕业|至今|离职|end|to/i.test(placeholder)
          ? 1
          : -1;
      const resolvedEnd = placeholderEnd >= 0 ? placeholderEnd : dateRangeEnd;
      if (genericRangeLabel && resolvedEnd >= 0) {
        label = resolvedEnd === 0 ? "开始时间" : "结束时间";
      }
    }
    const currentValue = getControlCurrentValue(element);
    const groupText = getRepeatGroupLabelText(element);
    let dateRangeKey = "";
    if (dateRangeEnd >= 0) {
      const rangeRoot = element.closest(".ant-picker-range,.el-date-editor--daterange,.el-date-editor--timerange,.arco-picker-range,[class*='range-picker'],[class*='RangePicker'],[class*='rangePicker']");
      if (rangeRoot) {
        dateRangeKey = getOrCreateFieldId(rangeRoot);
      }
    }

    return {
      fieldId: getOrCreateFieldId(element),
      type,
      tagName: element.tagName.toLowerCase(),
      label,
      dateRangeEnd,
      dateRangeKey,
      placeholder: normalizeText(element.getAttribute("placeholder")),
      name: normalizeText(element.getAttribute("name")),
      id: normalizeText(element.getAttribute("id")),
      required: Boolean(element.required || element.getAttribute("aria-required") === "true"),
      disabled: Boolean(element.disabled),
      readOnly: Boolean(element.readOnly || element.getAttribute("aria-readonly") === "true"),
      hasCurrentValue: hasMeaningfulControlValue(element, label, currentValue),
      currentValue,
      canFill,
      section: getSectionText(element),
      nearbyText,
      groupText,
      repeatGroupId: getFieldRepeatGroupId(element),
      options: getOptions(element),
      cssPath: getCssPath(element),
      siteAdapterId: adapter?.id || "",
      siteAdapterName: adapter?.name || ""
    };
  }


  export function getCssPath(element) {
    const parts = [];
    let current = element;

    while (current && current.nodeType === Node.ELEMENT_NODE && parts.length < 5) {
      let selector = current.nodeName.toLowerCase();
      if (current.id) {
        selector += `#${current.id}`;
        parts.unshift(selector);
        break;
      }

      const className = String(current.className || "")
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .join(".");
      if (className) {
        selector += `.${className}`;
      }

      parts.unshift(selector);
      current = current.parentElement;
    }

    return parts.join(" > ");
  }


  export function collectVisibleControls(root = document) {
    return Array.from(root.querySelectorAll(CONTROL_SELECTOR))
      .filter((element, index, array) => array.indexOf(element) === index)
      .filter((element) => !element.closest(`#${PANEL_ID}`))
      .filter((element) => isVisible(element) || Boolean(getFrameworkHiddenControlHost(element)));
  }


  export function getFrameworkHiddenControlHost(element) {
    if (!element || !(element instanceof Element)) {
      return null;
    }

    const host = element.closest?.(
      ".ant-select,.ant-radio-wrapper,.ant-checkbox-wrapper,.ant-switch,.el-select,.el-radio,.el-checkbox,.arco-select,.t-select"
    );
    return host && isVisible(host) ? host : null;
  }


  export function hasVisibleControls(root) {
    return collectVisibleControls(root).length > 0;
  }


  export function looksLikeEditableSummary(text) {
    return Boolean(text && text.length >= 8 && text.length <= 1400 && /[:：]/.test(text));
  }


  export function findActionRoot(actionElement) {
    let current = actionElement?.parentElement || null;
    let best = current;

    for (let depth = 0; current && depth < 8; depth += 1, current = current.parentElement) {
      const text = getTextWithoutControls(current);
      if (text && text.length <= 1400) {
        best = current;
        if (looksLikeEditableSummary(text)) {
          return current;
        }
      }
    }

    return best || actionElement?.parentElement || null;
  }


  export function findNextClosedEditButton() {
    const buttons = Array.from(
      document.querySelectorAll('button,[role="button"],input[type="button"],input[type="submit"]')
    );
    const editLabels = getAdapterActionLabels("edit");

    return (
      buttons.find((button) => {
        if (
          !isActionControl(button, editLabels) ||
          button.getAttribute(EDIT_ATTEMPT_ATTR) === "true"
        ) {
          return false;
        }

        const root = findActionRoot(button);
        if (!root) {
          return false;
        }

        const text = getTextWithoutControls(root);
        return looksLikeEditableSummary(text) && !hasVisibleControls(root);
      }) || null
    );
  }


  export async function expandEditableCardsForScan() {
    let expanded = 0;

    for (let i = 0; i < MAX_EDIT_EXPANSIONS; i += 1) {
      const button = findNextClosedEditButton();
      if (!button) {
        break;
      }

      button.setAttribute(EDIT_ATTEMPT_ATTR, "true");
      clickActionElement(button);
      expanded += 1;
      await sleep(180);
    }

    return expanded;
  }


  // 扫描副作用（点开折叠编辑卡片）经适配器钩子隔离：站点可覆盖展开策略，
  // scan 本体保持纯读。默认回落到通用 expandEditableCardsForScan。
  export async function runAdapterScanExpansion() {
    const adapter = getActiveSiteAdapter();
    const hook = adapter?.hooks?.scanExpand;
    if (typeof hook === "function") {
      return hook({ expandEditableCardsForScan });
    }
    return expandEditableCardsForScan();
  }


  export async function scanForm() {
    resetRepeatItemCaches();
    appState.currentSiteAdapter = detectSiteAdapter();
    const expandedEditCards = await runAdapterScanExpansion();
    const controls = collectVisibleControls();

    const fields = controls.map((element) => buildFieldMeta(element));
    const adapter = getActiveSiteAdapter();

    return {
      url: location.href,
      hostname: location.hostname,
      title: document.title,
      siteAdapter: adapter
        ? {
            id: adapter.id || "",
            name: adapter.name || "",
            confidence: adapter.confidence || 0
          }
        : null,
      scannedAt: new Date().toISOString(),
      expandedEditCards,
      fields
    };
  }


  export function findElementByCssPath(cssPath) {
    if (!cssPath) {
      return null;
    }

    try {
      const element = document.querySelector(cssPath);
      return element && isVisible(element) ? element : null;
    } catch {
      return null;
    }
  }


  export function scoreControlForField(element, field) {
    if (!field || !element) {
      return 0;
    }

    const nearbyText = getNearbyText(element);
    const sectionText = getSectionText(element);
    const currentValue = normalizeText(element.value || element.textContent || "", 180);
    let score = 0;

    score += textMatchScore(nearbyText, field.label) * 4;
    score += textMatchScore(nearbyText, field.nearbyText) * 2;
    score += textMatchScore(sectionText, field.section) * 2;
    score += textMatchScore(element.getAttribute("placeholder"), field.placeholder) * 3;
    score += textMatchScore(element.getAttribute("name"), field.name) * 3;
    score += textMatchScore(element.getAttribute("id"), field.id) * 3;
    score += textMatchScore(currentValue, field.value) * 2;

    if (field.type && getControlType(element) === field.type) {
      score += 2;
    }

    return score;
  }


  export function findControlByMetadata(field) {
    const controls = collectVisibleControls();
    let best = null;
    let bestScore = 0;

    for (const element of controls) {
      const score = scoreControlForField(element, field);
      if (score > bestScore) {
        best = element;
        bestScore = score;
      }
    }

    return bestScore >= 8 ? best : null;
  }


  export function findFieldElement(field) {
    if (!field) {
      return null;
    }

    if (field.fieldId) {
      const direct = document.querySelector(`[${FIELD_ATTR}="${CSS.escape(field.fieldId)}"]`);
      if (direct && (isVisible(direct) || getFrameworkHiddenControlHost(direct))) {
        return direct;
      }
    }

    const cssPathMatch = findElementByCssPath(field.cssPath);
    if (cssPathMatch && cssPathMatch.matches(CONTROL_SELECTOR)) {
      return cssPathMatch;
    }

    return findControlByMetadata(field);
  }


  export function scoreRootForField(root, field) {
    const text = getTextWithoutControls(root);
    let score = 0;

    score += textMatchScore(text, field?.label) * 4;
    score += textMatchScore(text, field?.nearbyText) * 2;
    score += textMatchScore(text, field?.section) * 3;
    score += textMatchScore(text, field?.placeholder) * 2;
    score += textMatchScore(text, field?.value) * 1;

    if (looksLikeEditableSummary(text)) {
      score += 2;
    }

    return score;
  }


  export function findEditButtonForField(field) {
    const buttons = Array.from(
      document.querySelectorAll('button,[role="button"],input[type="button"],input[type="submit"]')
    ).filter((button) => isActionControl(button, getAdapterActionLabels("edit")));

    let best = null;
    let bestScore = 0;

    for (const button of buttons) {
      const root = findActionRoot(button);
      if (!root) {
        continue;
      }

      const score = scoreRootForField(root, field);
      if (score > bestScore) {
        best = button;
        bestScore = score;
      }
    }

    return bestScore >= 8 ? best : null;
  }


  export async function openEditScopeForField(field) {
    const button = findEditButtonForField(field);
    if (!button) {
      return false;
    }

    button.setAttribute(EDIT_ATTEMPT_ATTR, "true");
    clickActionElement(button);
    await sleep(180);
    return true;
  }


  export function fieldNeedsEditMode(element) {
    if (!element) {
      return true;
    }

    return Boolean(element.disabled || element.readOnly || element.getAttribute("aria-readonly") === "true");
  }


  export async function resolveFieldElement(field) {
    let element = findFieldElement(field);

    if (!element || fieldNeedsEditMode(element)) {
      const opened = await openEditScopeForField(field);
      if (opened) {
        element = findFieldElement(field);
      }
    }

    return element;
  }