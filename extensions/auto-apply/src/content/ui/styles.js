import stylesText from "./styles.css";
import { MARK_ATTR, PANEL_ID, FLOAT_ID, PANEL_HIDDEN_ATTR, PANEL_COLLAPSED_ATTR, STYLE_ID } from "../kernel/constants.js";

export function injectStyle() {
  if (document.getElementById(STYLE_ID)) {
    return;
  }

  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = stylesText
    .split("__OJAF_MARK_ATTR__").join(MARK_ATTR)
    .split("__OJAF_PANEL_HIDDEN_ATTR__").join(PANEL_HIDDEN_ATTR)
    .split("__OJAF_PANEL_COLLAPSED_ATTR__").join(PANEL_COLLAPSED_ATTR)
    .split("__OJAF_PANEL_ID__").join(PANEL_ID)
    .split("__OJAF_FLOAT_ID__").join(FLOAT_ID);
  document.documentElement.appendChild(style);
}
