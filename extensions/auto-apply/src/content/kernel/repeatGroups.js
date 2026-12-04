import { getAdapterSelectors } from "./adapters.js";
import { CONTROL_SELECTOR, FIELD_ATTR, FLOAT_ID, PANEL_ID, REPEAT_GROUP_ATTR } from "./constants.js";
import { getControlContextLabel } from "./labels.js";
import { getTextWithoutControls, isVisible, normalizeMatchKey } from "./utils.js";
import { appState } from "../state.js";



  export function getOrCreateFieldId(element) {
    let fieldId = element.getAttribute(FIELD_ATTR);
    if (fieldId) {
      const holders = document.querySelectorAll(`[${FIELD_ATTR}="${CSS.escape(fieldId)}"]`);
      if (holders.length === 1 && holders[0] === element) {
        return fieldId;
      }
      fieldId = null;
    }
    if (!fieldId) {
      appState.fieldCounter += 1;
      fieldId = `arf_${Date.now().toString(36)}_${appState.fieldCounter}`;
      element.setAttribute(FIELD_ATTR, fieldId);
    }
    return fieldId;
  }


  export function getOrCreateRepeatGroupId(root) {
    let groupId = root.getAttribute(REPEAT_GROUP_ATTR);
    if (groupId) {
      const holders = document.querySelectorAll(`[${REPEAT_GROUP_ATTR}="${CSS.escape(groupId)}"]`);
      if (holders.length === 1 && holders[0] === root) {
        return groupId;
      }
      groupId = null;
    }
    if (!groupId) {
      appState.repeatGroupCounter += 1;
      groupId = `arg_${appState.repeatGroupCounter}`;
      root.setAttribute(REPEAT_GROUP_ATTR, groupId);
    }
    return groupId;
  }


  let repeatItemSignatureCache = new WeakMap();

  let repeatItemCandidateCache = new WeakMap();


  export function isRepeatItemRootCandidateCached(root) {
    if (!root) {
      return false;
    }
    if (repeatItemCandidateCache.has(root)) {
      return repeatItemCandidateCache.get(root);
    }
    const result = isRepeatItemRootCandidate(root);
    repeatItemCandidateCache.set(root, result);
    return result;
  }


  export function getRepeatItemSignature(root) {
    if (repeatItemSignatureCache.has(root)) {
      return repeatItemSignatureCache.get(root);
    }
    const controls = Array.from(root.querySelectorAll(CONTROL_SELECTOR))
      .filter((item, index, array) => array.indexOf(item) === index)
      .filter((item) => !item.closest(`#${PANEL_ID}`))
      .filter(isVisible)
      .slice(0, 24);
    const signature = new Set(
      controls.map((control) => normalizeMatchKey(getControlContextLabel(control))).filter(Boolean)
    );
    repeatItemSignatureCache.set(root, signature);
    return signature;
  }


  export function signaturesLikelySameItem(left, right) {
    if (!left?.size || !right?.size) {
      return false;
    }
    let shared = 0;
    for (const key of left) {
      if (right.has(key)) {
        shared += 1;
      }
    }
    return shared >= Math.max(1, Math.ceil(Math.min(left.size, right.size) / 2));
  }


  export function findRepeatItemInstanceRoot(element) {
    const { repeatItemSelector } = getAdapterSelectors();
    if (repeatItemSelector) {
      const adapterRoot = element?.closest?.(repeatItemSelector);
      if (isRepeatItemRootCandidateCached(adapterRoot)) {
        return adapterRoot;
      }
    }

    let current = element?.parentElement || null;
    for (let depth = 0; current && depth < 8; depth += 1, current = current.parentElement) {
      if (current.closest?.(`#${PANEL_ID}`)) {
        break;
      }
      if (!isRepeatItemRootCandidateCached(current)) {
        continue;
      }
      const parent = current.parentElement;
      if (!parent) {
        continue;
      }
      const signature = getRepeatItemSignature(current);
      if (!signature.size) {
        continue;
      }
      const hasTwinSibling = Array.from(parent.children || []).some(
        (sibling) =>
          sibling !== current &&
          isRepeatItemRootCandidateCached(sibling) &&
          signaturesLikelySameItem(signature, getRepeatItemSignature(sibling))
      );
      if (hasTwinSibling) {
        return current;
      }
    }

    // 单块回退：无孪生兄弟时复用最近的语义化重复块容器，
    // 保证同一块内的字段绑定到同一条资料记录，同时避免吞并整个表单/分区。
    const fallbackRoot = findRepeatItemRoot(element);
    if (fallbackRoot && getRepeatItemSignature(fallbackRoot).size >= 2) {
      return fallbackRoot;
    }
    return null;
  }


  export function getFieldRepeatGroupId(element) {
    const root = findRepeatItemInstanceRoot(element);
    return root ? getOrCreateRepeatGroupId(root) : "";
  }


  export function isRepeatItemRootCandidate(root) {
    if (!root || root.closest?.(`#${PANEL_ID}`)) {
      return false;
    }

    const controls = Array.from(root.querySelectorAll?.(CONTROL_SELECTOR) || []).filter(isVisible);
    if (controls.length < 2 || controls.length > 24) {
      return false;
    }

    const text = getTextWithoutControls(root);
    return Boolean(text && text.length <= 2600);
  }


  export function hasRepeatItemSemanticSignature(root) {
    const signature = getRepeatItemSignature(root);
    if (!signature?.size) {
      return false;
    }

    let domainHints = 0;
    let dateHints = 0;
    for (const key of signature) {
      if (/学校|院校|专业|学历|学位|公司|单位|部门|职位|岗位|工作内容|离职|项目名称|项目内容|本人职责|证书|技能|语言|奖惩|奖励|关系|亲属|家庭成员/.test(key)) {
        domainHints += 1;
      }
      if (/开始时间|结束时间|入学时间|毕业时间|起止时间|时间|日期/.test(key)) {
        dateHints += 1;
      }
    }

    // 普通“基本信息”分区内也有多个输入和日期，但它不是可重复资料块。
    // 只有出现教育/实习/项目/证书/家庭等领域标签，并通常伴随时间端点时，
    // 通用单块回退才把容器视为重复块。
    return domainHints >= 2 || (domainHints >= 1 && dateHints >= 1);
  }


  function hasNestedRepeatSemanticRoot(root) {
    const descendants = Array.from(root?.querySelectorAll?.("div,section,article,li,fieldset") || []).slice(0, 240);
    return descendants.some((child) =>
      isRepeatItemRootCandidateCached(child) &&
      hasRepeatItemSemanticSignature(child)
    );
  }


  export function findRepeatItemRoot(element) {
    if (!element) {
      return null;
    }

    const { repeatItemSelector } = getAdapterSelectors();
    if (repeatItemSelector) {
      const adapterRoot = element.closest(repeatItemSelector);
      if (isRepeatItemRootCandidate(adapterRoot)) {
        return adapterRoot;
      }
    }

    let current = element.parentElement;
    let best = null;
    for (let depth = 0; current && depth < 8; depth += 1, current = current.parentElement) {
      if (current.closest?.(`#${PANEL_ID}`)) {
        break;
      }

      const text = getTextWithoutControls(current);
      if (
        !best &&
        isRepeatItemRootCandidate(current) &&
        hasRepeatItemSemanticSignature(current) &&
        !hasNestedRepeatSemanticRoot(current)
      ) {
        best = current;
      }
      if (/家庭|社会关系|亲属/.test(text) && isRepeatItemRootCandidate(current)) {
        return current;
      }
    }

    return best;
  }


  export function findAddedBlockRoot(beforeNodes, triggerButton, beforeControlCounts) {
    // A replaced trigger means the outer form may have been rebuilt: new nodes alone
    // cannot distinguish old empty records from the requested new record.
    if (!(beforeNodes instanceof Set) || !beforeNodes.size || !triggerButton?.isConnected) {
      return null;
    }
    const added = Array.from(document.querySelectorAll("*")).filter((el) => !beforeNodes.has(el));
    const addedSet = new Set(added);
    const roots = added.filter((el) =>
      !addedSet.has(el.parentElement) &&
      !el.contains(triggerButton) &&
      !el.closest?.(`#${PANEL_ID},#${FLOAT_ID}`) &&
      el.querySelectorAll(CONTROL_SELECTOR).length > 0
    );
    // Use the nearest surviving trigger container. Multiple new control subtrees
    // are ambiguous, so do not relax category/position checks for any of them.
    for (let scope = triggerButton.parentElement; scope; scope = scope.parentElement) {
      const nearby = roots.filter((root) => scope.contains(root));
      if (nearby.length) {
        if (nearby.length !== 1 || !beforeControlCounts?.has(scope)) {
          return null;
        }
        const root = nearby[0];
        const growth = scope.querySelectorAll(CONTROL_SELECTOR).length - beforeControlCounts.get(scope);
        // A rebuilt list includes old controls too. Its subtree size exceeds the
        // actual control growth, so it is not proof of a single newly added item.
        return growth > 0 && root.querySelectorAll(CONTROL_SELECTOR).length === growth ? root : null;
      }
    }
    return null;
  }
export function resetRepeatItemCaches() {
  repeatItemSignatureCache = new WeakMap();
  repeatItemCandidateCache = new WeakMap();
}
