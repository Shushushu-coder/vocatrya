import { FLOAT_ID, MARK_ATTR } from "../kernel/constants.js";
import { getFrameworkHiddenControlHost } from "../kernel/scan.js";
import { appState } from "../state.js";
import { injectStyle } from "./styles.js";



  export function markElement(element, mark, title) {
    injectStyle();
    element.setAttribute(MARK_ATTR, mark);
    const host = getFrameworkHiddenControlHost(element);
    if (host && host !== element) {
      host.setAttribute(MARK_ATTR, mark);
    }
    if (title) {
      element.setAttribute("title", title);
    }
  }


  export function clearElementMark(element) {
    if (!element) {
      return;
    }
    element.removeAttribute(MARK_ATTR);
    const host = getFrameworkHiddenControlHost(element);
    if (host && host !== element) {
      host.removeAttribute(MARK_ATTR);
    }
  }


  export function clearMarks() {
    document.querySelectorAll(`[${MARK_ATTR}]`).forEach((element) => {
      element.removeAttribute(MARK_ATTR);
    });
    appState.autofillSummary = null;
    const floating = document.getElementById(FLOAT_ID);
    if (floating) {
      floating.hidden = true;
    }
  }