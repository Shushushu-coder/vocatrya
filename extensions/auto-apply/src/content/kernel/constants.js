export const SCRIPT_VERSION = "0.8.7-ai-first-cn";


  export const FIELD_ATTR = "data-ojaf-field-id";

  export const REPEAT_GROUP_ATTR = "data-ojaf-repeat-id";

  export const MARK_ATTR = "data-ojaf-mark";

  export const EDIT_ATTEMPT_ATTR = "data-ojaf-edit-attempted";

  export const STYLE_ID = "ojaf-autofill-style";

  export const PANEL_ID = "ojaf-profile-panel";

  export const FLOAT_ID = "ojaf-floating-status";

  export const PANEL_HIDDEN_ATTR = "data-ojaf-hidden";

  export const PANEL_COLLAPSED_ATTR = "data-ojaf-collapsed";

  export const MAX_EDIT_EXPANSIONS = 20;

  export const PROFILE_PANEL_STATE_DEBOUNCE_MS = 300;


  export const CONTROL_SELECTOR = [
    'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"])',
    "textarea",
    "select",
    '[contenteditable="true"]',
    '[role="textbox"]',
    '[role="combobox"]',
    '[role="radio"]',
    '[role="checkbox"]'
  ].join(",");


  export const CHOICE_FIELD_CONTROL_SELECTOR = 'input:not([type="hidden"]),select,textarea,[role="combobox"]';

  export const CHOICE_POPUP_SELECTOR = [
    '[role="listbox"]',
    '[role="menu"]',
    '[class*="dropdown"]',
    '[class*="Dropdown"]',
    '[class*="popup"]',
    '[class*="popper"]',
    '[class*="select-menu"]'
  ].join(",");


  export const EXPANDABLE_REPEAT_CATEGORIES = ["教育经历", "实习经历", "工作经历", "项目经历"];

  export const ADD_BLOCK_LABEL_PATTERNS = {
    教育经历: /(添加|新增|再加|继续添加|＋|\+)\s*一?(段|条|个|份|项|块)?\s*(教育经历|教育|学习经历|教育背景)/,
    实习经历: /(添加|新增|再加|继续添加|＋|\+)\s*一?(段|条|个|份|项|块)?\s*(实习经历|实习)/,
    工作经历: /(添加|新增|再加|继续添加|＋|\+)\s*一?(段|条|个|份|项|块)?\s*(工作经历|职业经历|工作经验|工作)/,
    项目经历: /(添加|新增|再加|继续添加|＋|\+)\s*一?(段|条|个|份|项|块)?\s*(项目经历|项目经验|项目)/
  };

  export const UNSAFE_ACTION_LABEL = /提交|投递|发送|保存|申请|确定|完成|取消|删除|移除|编辑|修改|清空|重置|退出|返回|下一步|上一步|预览|打印/;