import { getElementText, normalizeMatchKey, normalizeText } from "../utils.js";



  export function parseProfileDateParts(value) {
    const text = normalizeText(value, 80);
    if (!text) {
      return {};
    }
    if (/至今|长期|现在|目前|今止|present|now/i.test(text)) {
      return { special: "present" };
    }
    // 完整日期要求两段都有真实分隔符；否则「2024-09」会回溯成 {month:0, day:9}
    const full = text.match(/(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})/);
    if (full) {
      return { year: full[1], month: full[2], day: full[3] };
    }
    const yearMonth = text.match(/(\d{4})\s*[年\-/.]\s*(\d{1,2})/);
    if (yearMonth) {
      return { year: yearMonth[1], month: yearMonth[2], day: "" };
    }
    const yearOnly = text.match(/(\d{4})/);
    if (yearOnly) {
      return { year: yearOnly[1], month: "", day: "" };
    }
    return {};
  }


  export function formatDatePartsForPicker(parts, format) {
    if (!parts?.year || parts.special === "present") {
      return "";
    }
    const year = parts.year;
    const month = parts.month ? String(Number(parts.month)).padStart(2, "0") : "";
    const day = parts.day ? String(Number(parts.day)).padStart(2, "0") : "";
    if (format === "YYYY") {
      return year;
    }
    if (format === "YYYY-Q") {
      return month ? `${year}-Q${Math.min(4, Math.ceil(Number(month) / 3))}` : "";
    }
    if (format === "YYYY-MM") {
      return month ? `${year}-${month}` : "";
    }
    return month && day ? `${year}-${month}-${day}` : "";
  }


  export function datesDisplayEquivalent(displayValue, expected, format) {
    const shown = parseProfileDateParts(displayValue);
    const target = parseProfileDateParts(expected);
    if (!shown.year || !target.year || shown.year !== target.year) {
      return false;
    }
    if (format === "YYYY") {
      return true;
    }
    if (format === "YYYY-Q") {
      return Math.ceil(Number(shown.month || 0) / 3) === Math.ceil(Number(target.month || 0) / 3);
    }
    if (!shown.month || Number(shown.month) !== Number(target.month)) {
      return false;
    }
    if (format === "YYYY-MM") {
      return true;
    }
    return !target.day || Number(shown.day) === Number(target.day);
  }


  export function getFieldValidationError(element) {
    const item = element?.closest?.(".ant-form-item,.el-form-item,[class*='form-item'],[class*='formItem']");
    if (!item) {
      return "";
    }
    const cls = String(item.className || "");
    if (/has-error|is-error|has-feedback/.test(cls)) {
      const message = item.querySelector(
        ".ant-form-item-explain-error,.el-form-item__error,[class*='explain-error'],[class*='error-message'],[role='alert']"
      );
      return normalizeText(message ? message.textContent : "校验未通过", 120) || "校验未通过";
    }
    return "";
  }


  export function closeActiveOverlay() {
    const active = document.activeElement;
    if (active && active instanceof HTMLElement) {
      active.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true, cancelable: true }));
      active.blur();
    }
  }


  export function closeOverlaysViaOutsideClick() {
    // 模拟点击空白处，让 antd 收起残留的 Select/Picker 浮层
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
    document.body.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window }));
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
  }


  export function resolveEditableTarget(element) {
    if (!element || !(element instanceof Element)) {
      return null;
    }

    if (
      element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement ||
      element instanceof HTMLSelectElement ||
      element.isContentEditable
    ) {
      return element;
    }

    const role = element.getAttribute("role");
    if (role === "radio" || role === "checkbox") {
      return element;
    }

    const input = element.querySelector?.('input:not([type="hidden"]),textarea,[contenteditable="true"]');
    return input || element;
  }


  export function isChoiceControlChecked(element) {
    if (!element) {
      return false;
    }
    if (element instanceof HTMLInputElement && ["checkbox", "radio"].includes(element.type)) {
      return Boolean(element.checked);
    }
    if (element.getAttribute("aria-checked") === "true") {
      return true;
    }
    const wrapper = element.closest?.(".ant-radio-wrapper,.ant-checkbox-wrapper,.el-radio,.el-checkbox,[class*='radio'],[class*='checkbox']");
    return Boolean(wrapper?.querySelector?.(".ant-radio-checked,.ant-checkbox-checked,[class*='checked']"));
  }


  export function getChoiceLabelText(element) {
    if (!element) {
      return "";
    }

    const parent = element.closest("label") || element.parentElement;
    const siblings = [];
    if (parent) {
      siblings.push(getElementText(parent));
      if (parent.nextElementSibling) {
        siblings.push(getElementText(parent.nextElementSibling));
      }
      if (parent.previousElementSibling) {
        siblings.push(getElementText(parent.previousElementSibling));
      }
    }

    return normalizeText(siblings.filter(Boolean).join(" "), 120);
  }


  export function normalizeChoiceLabel(value) {
    return normalizeMatchKey(value)
      .replace(/大学本科/g, "本科")
      .replace(/学校级/g, "校级")
      .replace(/学院级/g, "院级")
      .replace(/离异/g, "离婚");
  }


  export function normalizeChoiceValue(value, fallback = "") {
    const text = normalizeText(value == null ? fallback : value, 80);
    if (!text) {
      return "";
    }
    if (/^(是|yes|true|1|on)$/i.test(text)) {
      return "是";
    }
    if (/^(否|no|false|0|off)$/i.test(text)) {
      return "否";
    }
    return text;
  }


  export function normalizeDateValue(value) {
    const text = normalizeText(value, 80);
    if (!text) {
      return "";
    }

    const yearMonthDay = text.match(/(\d{4})[./-](\d{1,2})[./-](\d{1,2})/);
    if (yearMonthDay) {
      const [, year, month, day] = yearMonthDay;
      return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }

    const yearMonth = text.match(/(\d{4})[./-](\d{1,2})/);
    if (yearMonth) {
      const [, year, month] = yearMonth;
      return `${year}-${String(month).padStart(2, "0")}`;
    }

    const chineseYearMonthDay = text.match(/(\d{4})年(\d{1,2})月(\d{1,2})日?/);
    if (chineseYearMonthDay) {
      const [, year, month, day] = chineseYearMonthDay;
      return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }

    const chineseYearMonth = text.match(/(\d{4})年(\d{1,2})月/);
    if (chineseYearMonth) {
      const [, year, month] = chineseYearMonth;
      return `${year}-${String(month).padStart(2, "0")}`;
    }

    return text;
  }


  export function choiceTextMatches(label, target) {
    const left = normalizeChoiceLabel(label);
    const right = normalizeChoiceLabel(target);
    if (!left || !right) {
      return false;
    }
    return left === right || left.includes(right) || right.includes(left);
  }