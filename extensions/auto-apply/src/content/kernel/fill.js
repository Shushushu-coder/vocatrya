import { getActiveSiteAdapter } from "./adapters.js";
import { ADD_BLOCK_LABEL_PATTERNS, CONTROL_SELECTOR, EXPANDABLE_REPEAT_CATEGORIES, FIELD_ATTR, PANEL_ID, UNSAFE_ACTION_LABEL } from "./constants.js";
import { createAutofillCandidate, inferFieldLabel, isCategoryCompatibleForMapping, scoreAutofillCandidate } from "./match.js";
import { buildAutofillPlan, generateAutofillPlan, updateAutofillDebugResults } from "./plan.js";
import { getCurrentProfileEntries } from "./profileModel.js";
import { findAddedBlockRoot } from "./repeatGroups.js";
import { createAutofillJournal, getAutofillJournal, getLatestAutofillJournal, recordJournalResult, snapshotJournalEntry, undoAutofillJournal } from "./journal.js";
import { findFieldElement, getControlType, resolveFieldElement, scanForm } from "./scan.js";
import { clickActionElement, getElementText, isVisible, normalizeText, sleep } from "./utils.js";
import { closeOverlaysViaOutsideClick, getFieldValidationError, resolveEditableTarget } from "./writers/common.js";
import { detectFrameworkWriter, nativeWriter } from "./writers/index.js";
import { appState, clearAutofillProgress, getAutofillAiSnapshot, getProfilePanelStateSnapshot, isCurrentAutofillRun, sanitizeAutofillAiUsage, setAutofillProgress, setAutofillSummary, startAutofillRun } from "../state.js";
import { clearElementMark, clearMarks, markElement } from "../ui/marks.js";
import { persistProfilePanelState, renderProfilePanel, setProfilePanelStatus } from "../ui/profilePanel.js";



  export async function runOneClickAutofill() {
    const runId = startAutofillRun("开始填写");
    if (!runId) {
      setProfilePanelStatus("当前已有填写任务在运行，请稍候。", true);
      return { ok: false, reason: "busy" };
    }

    try {
      clearMarks();
      setProfilePanelStatus("正在扫描页面并准备一键填写...");
      const planResult = await generateAutofillPlan({ runId, continueRun: true });
      if (!planResult?.ok) {
        return planResult || { ok: false, reason: "plan failed" };
      }

      const plan = planResult.plan;
      const aiUsage = sanitizeAutofillAiUsage(planResult.aiUsage || getAutofillAiSnapshot());
      const autoFillIds = plan?.autoFillIds instanceof Set
        ? plan.autoFillIds
        : new Set(Array.isArray(plan?.autoFillIds) ? plan.autoFillIds : []);

      if (!plan || autoFillIds.size === 0) {
        const unmatchedBlocks = Array.isArray(plan?.unmatchedBlocks) ? plan.unmatchedBlocks : [];
        const unmatchedNote = formatUnmatchedBlocksNote(unmatchedBlocks);
        setProfilePanelStatus(`本页没有自动填写项${unmatchedNote || "，橙色字段需要手动处理"}。可以打开资料面板查看和复制资料。`, true);
        const skippedCount = await markDeferredPlanCandidates(plan, autoFillIds);
        await markUnmatchedRepeatBlocks(plan);
        const summary = {
          attempted: 0,
          filled: 0,
          failed: 0,
          skipped: skippedCount || plan?.candidates?.length || 0,
          unmatched: unmatchedBlocks.length,
          unmatchedBlocks: unmatchedBlocks.map((block) => block.label),
          total: plan?.candidates?.length || 0,
          message: `没有找到可自动填写的字段${unmatchedNote || "，橙色标记需要手动处理"}。`,
          aiUsage
        };
        setAutofillSummary(summary);
        updateAutofillDebugResults(summary, []);
        return {
          ok: false,
          reason: "no candidates",
          unmatched: unmatchedBlocks.length,
          unmatchedBlocks: unmatchedBlocks.map((block) => block.label),
          aiUsage,
          aiUsed: aiUsage.used,
          aiFallbackReason: aiUsage.fallbackReason
        };
      }

      setAutofillProgress("填写匹配项", 94, `本地准备填写 ${autoFillIds.size} 项`);
      const beforeCount = autoFillIds.size;
      const fillResult = await applyAutofillPlan(plan, autoFillIds, { runId });
      if (appState.profilePanelVisible) {
        renderProfilePanel();
      }
      if (!fillResult?.ok) {
        return fillResult || { ok: false, reason: "fill failed" };
      }
      return {
        ok: true,
        autoFilled: beforeCount,
        filled: fillResult.filled || 0,
        failed: fillResult.failed || 0,
        skipped: fillResult.skipped || 0,
        unmatched: fillResult.unmatched || 0,
        unmatchedBlocks: fillResult.unmatchedBlocks || [],
        total: fillResult.total || 0,
        aiUsage,
        aiUsed: aiUsage.used,
        aiFallbackReason: aiUsage.fallbackReason
      };
    } catch (error) {
      setProfilePanelStatus(`一键填写失败：${error.message}`, true);
      throw error;
    } finally {
      clearAutofillProgress();
    }
  }


  export function orderCandidatesByDateRangeKey(candidates) {
    const byKey = new Map();
    for (const candidate of candidates) {
      const key = candidate?.field?.dateRangeKey;
      if (key) {
        if (!byKey.has(key)) {
          byKey.set(key, []);
        }
        byKey.get(key).push(candidate);
      }
    }
    if (!byKey.size) {
      return candidates;
    }
    const emitted = new Set();
    const result = [];
    for (const candidate of candidates) {
      const key = candidate?.field?.dateRangeKey;
      if (!key) {
        result.push(candidate);
        continue;
      }
      if (emitted.has(key)) {
        continue;
      }
      emitted.add(key);
      result.push(...(byKey.get(key) || []));
    }
    return result;
  }


  export async function applyAutofillPlan(plan, autoFillIds, options = {}) {
    const runId = Number(options.runId || 0);
    if (appState.autofillInProgress && !isCurrentAutofillRun(runId)) {
      setProfilePanelStatus("当前正在处理其他填写任务，请稍候。", true);
      return { ok: false, reason: "busy" };
    }

    const autoFillSet = autoFillIds instanceof Set ? autoFillIds : new Set(autoFillIds || []);
    if (!plan || autoFillSet.size === 0) {
      setProfilePanelStatus("没有找到可自动填写的匹配项。", true);
      return { ok: false, reason: "no autofill candidates" };
    }

    const autoFillCandidates = plan.candidates.filter((candidate) => autoFillSet.has(candidate.id));
    if (autoFillCandidates.length === 0) {
      setProfilePanelStatus("没有找到可自动填写项。", true);
      return { ok: false, reason: "empty autofill candidates" };
    }

    // 同一 RangePicker 的两端必须连续填写：中途焦点离开会重置未提交的区间
    const orderedCandidates = orderCandidatesByDateRangeKey(autoFillCandidates);

    setProfilePanelStatus("正在把匹配项填写到当前网页...");
    if (isCurrentAutofillRun(runId)) {
      setAutofillProgress("填写匹配项", 94, `本地准备填写 ${autoFillCandidates.length} 项`);
    }
    const journal = options.journal || createAutofillJournal(runId);
    const results = [];
    const filledElements = new Set();
    const resultByElement = new Map();

    for (let index = 0; index < orderedCandidates.length; index += 1) {
      const candidate = orderedCandidates[index];
      const field = candidate.field;
      let element = await resolveFieldElement(field);
      let ok = false;
      let note = "";

      if (element) {
        if (candidate.alreadyMatches) {
          ok = true;
          note = "当前值已匹配本机资料";
        } else {
          const journalEntry = snapshotJournalEntry(journal, candidate, element);
          const fillResult = await fillElementSmart(element, candidate.value, field, candidate);
          recordJournalResult(journalEntry, fillResult, element);
          ok = Boolean(fillResult?.ok);
          note = fillResult?.reason || fillResult?.warning || "";
        }
      } else {
        note = "未找到可自动填写控件";
      }

      if (element) {
        markElement(element, ok ? "filled" : "uncertain", `${ok ? "自动填写" : "待处理"}: ${candidate.fieldLabel || candidate.sourceLabel || candidate.id}`);
      }

      if (isCurrentAutofillRun(runId)) {
        const percent = 94 + Math.round(((index + 1) / orderedCandidates.length) * 6);
        setAutofillProgress("填写匹配项", percent, `本地已处理 ${index + 1}/${orderedCandidates.length} 项`);
      }

      if (ok && element) {
        filledElements.add(element);
      }

      const result = { id: candidate.id, ok, note };
      results.push(result);
      if (element) resultByElement.set(element, result);
    }

    // 资料条目多于页面块时，尝试点击经识别的新增块按钮补齐，再填写新块；
    // 预览显式勾选子集时必须严格按勾选范围执行，不能扩写未勾选的重复块。
    const expandResult = options.allowExpansion === false
      ? { results: [], filled: 0, created: 0, notes: [], elements: new Set() }
      : await runAdapterFillExpansion(plan, runId, journal);
    for (const extraResult of expandResult.results) {
      results.push(extraResult);
    }

    // 区间日期成对审计：任一端未提交时两端都不计为成功
    await auditRangePairsAfterFill(filledElements, expandResult, resultByElement);

    const filledCount = filledElements.size + expandResult.filled;
    const failedCount = results.filter((result) => !result.ok).length;
    const skippedCount = await markDeferredPlanCandidates(plan, autoFillSet);
    await markUnmatchedRepeatBlocks(plan);
    const unmatchedBlocks = Array.isArray(plan?.unmatchedBlocks) ? plan.unmatchedBlocks : [];
    const unmatchedNote = formatUnmatchedBlocksNote(unmatchedBlocks);
    const expandNote = expandResult.notes.length ? `；${expandResult.notes.join("；")}` : "";
    const summary = {
      attempted: results.length,
      filled: filledCount,
      failed: failedCount,
      skipped: skippedCount,
      unmatched: unmatchedBlocks.length,
      unmatchedBlocks: unmatchedBlocks.map((block) => block.label),
      expandedBlocks: expandResult.created,
      expandNotes: expandResult.notes,
      pending: failedCount + skippedCount,
      total: plan?.candidates?.length || results.length,
      message: `页面已标记：绿色为已填写，橙色为待处理${unmatchedNote}${expandNote}。`,
      aiUsage: getAutofillAiSnapshot()
    };
    setProfilePanelStatus(`已自动填写 ${filledCount} 项，待处理 ${summary.pending} 项${unmatchedNote}${expandNote}。`);
    setAutofillSummary(summary);
    updateAutofillDebugResults(summary, results);
    await persistProfilePanelState(getProfilePanelStateSnapshot());
    return {
      ok: true,
      attempted: results.length,
      filled: filledCount,
      failed: failedCount,
      skipped: skippedCount,
      unmatched: unmatchedBlocks.length,
      unmatchedBlocks: unmatchedBlocks.map((block) => block.label),
      expandedBlocks: expandResult.created,
      expandNotes: expandResult.notes,
      total: plan?.candidates?.length || results.length,
      aiUsage: summary.aiUsage,
      results
    };
  }


  export function findAddBlockButton(category) {
    const pattern = ADD_BLOCK_LABEL_PATTERNS[category];
    if (!pattern) {
      return null;
    }

    const candidates = Array.from(
      document.querySelectorAll("button,a,[role='button'],.ant-btn,.el-button,span,div")
    )
      .filter((element) => !element.closest(`#${PANEL_ID}`))
      .filter((element) => !element.disabled && element.getAttribute("aria-disabled") !== "true")
      .filter(isVisible);

    for (const element of candidates) {
      const text = normalizeText(getElementText(element), 40);
      if (!text || text.length > 24 || !pattern.test(text) || UNSAFE_ACTION_LABEL.test(text)) {
        continue;
      }
      const clickable = element.closest("button,a") || element.closest("[role='button'],.ant-btn,.el-button");
      if (!clickable || clickable.disabled || clickable.getAttribute("aria-disabled") === "true") {
        continue;
      }
      // A native button defaults to submit, even when its child says "添加".
      // Links can navigate; only explicit buttons and non-link button roles are safe here.
      if (clickable instanceof HTMLButtonElement ? clickable.type !== "button" :
        clickable.tagName === "A" || clickable.getAttribute("role") !== "button") {
        continue;
      }
      const actionText = normalizeText(getElementText(clickable), 80);
      if (!actionText || actionText.length > 24 || !pattern.test(actionText) || UNSAFE_ACTION_LABEL.test(actionText)) {
        continue;
      }
      return clickable;
    }

    return null;
  }


  export function getMaxRepeatGroupIndexForCategory(fields, category) {
    let max = 0;
    for (const field of fields || []) {
      if ((field?.inferredCategory || "") === category) {
        max = Math.max(max, Number(field?.repeatGroupIndex || 0));
      }
    }
    return max;
  }


  export async function waitForControlGrowth(beforeCount, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (document.querySelectorAll(CONTROL_SELECTOR).length > beforeCount) {
        return true;
      }
      await sleep(140);
    }
    return false;
  }


  export async function auditRangePairsAfterFill(filledElements, expandResult, resultByElement) {
    const roots = Array.from(document.querySelectorAll(".ant-picker-range"))
      .filter((root) => Array.from(root.querySelectorAll("input"))
        .some((input) => filledElements.has(input) || expandResult.elements.has(input)));
    if (!roots.length) return;
    const previousValues = new Map(roots.flatMap((root) => Array.from(root.querySelectorAll("input"))
      .map((input) => [input, normalizeText(input.value || "", 80)])));
    if (document.querySelector(".ant-picker-dropdown:not(.ant-picker-dropdown-hidden)")) {
      closeOverlaysViaOutsideClick();
      await sleep(140);
    }
    for (const root of roots) {
      const inputs = Array.from(root.querySelectorAll("input"));
      const rejected = inputs.some((input) => !normalizeText(input.value || "", 80) ||
        input.getAttribute("aria-invalid") === "true" || getFieldValidationError(input) ||
        normalizeText(input.value || "", 80) !== previousValues.get(input));
      if (!rejected) continue;
      for (const input of inputs) {
        if (!filledElements.has(input) && !expandResult.elements.has(input)) continue;
        const note = "区间日期未成对提交或关闭后被控件拒绝";
        markElement(input, "uncertain", `待处理: ${note}`);
        filledElements.delete(input);
        if (expandResult.elements.delete(input)) expandResult.filled -= 1;
        const result = resultByElement.get(input) || expandResult.resultByElement.get(input);
        if (result) { result.ok = false; result.note = note; }
      }
    }
  }


  export function buildExpandedBlockCandidates(newFields, candidates, entries, category, targetItemIndex, blockRoot) {
    const inAddedBlock = (field) => {
      if (!blockRoot || !field?.fieldId) {
        return false;
      }
      const el = document.querySelector(`[${FIELD_ATTR}="${CSS.escape(field.fieldId)}"]`);
      return Boolean(el && el !== blockRoot && blockRoot.contains(el));
    };
    const domOnlyIds = new Set();
    const eligibleFields = newFields.filter((field) => {
      if (!field?.canFill || field.hasCurrentValue) {
        return false;
      }
      if (field.inferredCategory === category) {
        return !field.repeatGroupIndex || Number(field.repeatGroupIndex) === targetItemIndex;
      }
      // 标签推断可能把同一块内字段归到相邻类别（如"起止时间"被归到工作经历）；
      // DOM 上确实落在刚新增的块内且类别兼容时，仍按目标条目绑定。
      if (inAddedBlock(field) && isCategoryCompatibleForMapping(field.inferredCategory, category)) {
        domOnlyIds.add(field.fieldId);
        return true;
      }
      return false;
    });
    const eligibleIds = new Set(eligibleFields.map((field) => field.fieldId));
    const itemEntries = (entries || []).filter(
      (entry) =>
        entry?.hasValue &&
        entry.category === category &&
        Number(entry.itemOccurrenceIndex || 0) === targetItemIndex
    );
    const newCandidates = (candidates || []).filter(
      (candidate) =>
        eligibleIds.has(candidate.fieldId) &&
        candidate.shouldAutoFill &&
        candidate.sourceCategory === category &&
        Number(candidate.sourceItemOccurrenceIndex || 0) === targetItemIndex
    );
    const coveredFieldIds = new Set(newCandidates.map((candidate) => candidate.fieldId));
    for (const field of eligibleFields) {
      if (coveredFieldIds.has(field.fieldId) || !field?.canFill) {
        continue;
      }
      const fieldLabel = field.inferredLabel || inferFieldLabel(field);
      const scoringField = domOnlyIds.has(field.fieldId) ? { ...field, repeatGroupIndex: 0 } : field;
      let bestEntry = null;
      let bestScore = -9999;
      for (const entry of itemEntries) {
        const score = scoreAutofillCandidate(scoringField, entry, fieldLabel, category);
        if (score > bestScore) {
          bestScore = score;
          bestEntry = entry;
        }
      }
      if (!bestEntry || bestScore < 18) {
        continue;
      }
      const candidate = createAutofillCandidate(field, bestEntry, bestScore);
      if (candidate?.value && candidate.shouldAutoFill) {
        newCandidates.push(candidate);
      }
    }

    // Keep range endpoints in DOM order; setting a start after an end can reset controlled pickers.
    const order = new Map(eligibleFields.map((field, index) => [field.fieldId, index]));
    return newCandidates.sort((a, b) => order.get(a.fieldId) - order.get(b.fieldId));
  }


  // 重复块补建副作用经适配器钩子隔离，默认回落通用 expandMissingRepeatBlocks
  export async function runAdapterFillExpansion(plan, runId, journal) {
    const hook = getActiveSiteAdapter()?.hooks?.fillExpand;
    if (typeof hook === "function") {
      return hook({ plan, runId, journal, expandMissingRepeatBlocks });
    }
    return expandMissingRepeatBlocks(plan, runId, journal);
  }


  export async function expandMissingRepeatBlocks(plan, runId, journal) {
    const result = { filled: 0, created: 0, notes: [], results: [], elements: new Set(), resultByElement: new Map() };
    try {
      const entries = Array.isArray(plan?.entries) ? plan.entries : getCurrentProfileEntries();
      const needed = new Map();
      for (const entry of entries) {
        const index = Number(entry?.itemOccurrenceIndex || 0);
        if (index > 0 && entry?.hasValue && EXPANDABLE_REPEAT_CATEGORIES.includes(entry?.category)) {
          needed.set(entry.category, Math.max(needed.get(entry.category) || 0, index));
        }
      }
      if (!needed.size) {
        return result;
      }

      let latestFields = Array.isArray(plan?.scan?.fields) ? plan.scan.fields : [];
      let totalCreated = 0;

      for (const [category, maxItem] of needed.entries()) {
        let attempts = 0;
        while (attempts < 4 && totalCreated < 6) {
          const existing = getMaxRepeatGroupIndexForCategory(latestFields, category);
          if (existing >= maxItem) {
            break;
          }

          const button = findAddBlockButton(category);
          if (!button) {
            result.notes.push(`${category}第${existing + 1}段及以后：未找到可靠的「新增${category}」按钮，请手动添加`);
            break;
          }

          const beforeFieldIds = new Set(
            latestFields.map((field) => field?.fieldId).filter(Boolean)
          );
          const beforeNodes = new Set(document.querySelectorAll("*"));
          const beforeControlCounts = new Map();
          for (let scope = button.parentElement; scope; scope = scope.parentElement) {
            beforeControlCounts.set(scope, scope.querySelectorAll(CONTROL_SELECTOR).length);
          }
          const beforeCount = document.querySelectorAll(CONTROL_SELECTOR).length;
          clickActionElement(button);
          const grown = await waitForControlGrowth(beforeCount, 1800);
          if (!grown) {
            attempts += 1;
            continue;
          }

          totalCreated += 1;
          result.created += 1;
          if (isCurrentAutofillRun(runId)) {
            setAutofillProgress("填写匹配项", 96, `已新增${category}块，正在填写`);
          }

          const rescan = await scanForm();
          const replan = buildAutofillPlan(rescan);
          latestFields = Array.isArray(replan?.scan?.fields) ? replan.scan.fields : latestFields;

          const newFields = latestFields.filter((field) => !beforeFieldIds.has(field.fieldId));
          const newCandidates = buildExpandedBlockCandidates(
            newFields, replan?.candidates, entries, category, existing + 1,
            findAddedBlockRoot(beforeNodes, button, beforeControlCounts)
          );

          for (const candidate of newCandidates) {
            const element = await resolveFieldElement(candidate.field);
            let ok = false;
            let note = "";
            if (element) {
              if (candidate.alreadyMatches) {
                ok = true;
                note = "当前值已匹配本机资料";
              } else {
                const journalEntry = journal ? snapshotJournalEntry(journal, candidate, element) : null;
                const fillResult = await fillElementSmart(element, candidate.value, candidate.field, candidate);
                if (journalEntry) {
                  recordJournalResult(journalEntry, fillResult, element);
                }
                ok = Boolean(fillResult?.ok);
                note = fillResult?.reason || fillResult?.warning || "";
              }
            } else {
              note = "未找到可自动填写控件";
            }
            if (element) {
              markElement(
                element,
                ok ? "filled" : "uncertain",
                `${ok ? "自动填写" : "待处理"}: ${candidate.fieldLabel || candidate.sourceLabel || candidate.id}`
              );
            }
            if (ok && element) {
              result.filled += 1;
              result.elements.add(element);
            }
            const fieldResult = { id: candidate.id, ok, note };
            result.results.push(fieldResult);
            if (element) result.resultByElement.set(element, fieldResult);
          }
        }
      }
    } catch (error) {
      result.notes.push(`新增经历块过程出错：${normalizeText(error?.message || error, 120)}`);
    }
    return result;
  }


  export async function markDeferredPlanCandidates(plan, autoFillIds) {
    if (!plan || !Array.isArray(plan.candidates)) {
      return 0;
    }

    const autoFillSet = autoFillIds instanceof Set ? autoFillIds : new Set(autoFillIds || []);
    let count = 0;
    for (const candidate of plan.candidates) {
      if (autoFillSet.has(candidate.id)) {
        continue;
      }
      if (!candidate.canAutoFill) {
        continue;
      }
      const element = findFieldElement(candidate.field);
      if (!element) {
        continue;
      }
      markElement(element, "uncertain", `待处理: ${candidate.fieldLabel || candidate.sourceLabel || candidate.id}`);
      count += 1;
      if (count % 12 === 0) {
        await sleep(0);
      }
    }
    return count;
  }


  export function formatUnmatchedBlocksNote(blocks) {
    const count = Array.isArray(blocks) ? blocks.length : 0;
    if (!count) {
      return "";
    }
    const labels = blocks
      .map((block) => block?.label || "")
      .filter(Boolean)
      .slice(0, 3)
      .join("、");
    return `，${count} 个重复块无匹配资料条目${labels ? `（${labels}）` : ""}`;
  }


  export async function markUnmatchedRepeatBlocks(plan) {
    const blocks = Array.isArray(plan?.unmatchedBlocks) ? plan.unmatchedBlocks : [];
    if (blocks.length === 0) {
      return 0;
    }

    const fieldById = new Map((plan?.scan?.fields || []).map((field) => [field.fieldId, field]));
    let count = 0;
    for (const block of blocks) {
      for (const fieldId of block.fieldIds || []) {
        const element = findFieldElement(fieldById.get(fieldId));
        if (!element) {
          continue;
        }
        markElement(element, "uncertain", `无匹配资料条目: ${block.label}`);
        count += 1;
        if (count % 12 === 0) {
          await sleep(0);
        }
      }
    }
    return count;
  }


  export async function fillElementSmart(element, value, field, candidate) {
    if (!element) {
      return { ok: false, reason: "field not found" };
    }

    const type = getControlType(element);
    if (element.disabled || element.getAttribute("aria-disabled") === "true") {
      return { ok: false, reason: "field disabled" };
    }

    if (type === "file") {
      return { ok: false, reason: "file upload requires manual selection" };
    }

    const editableTarget = resolveEditableTarget(element);
    if (editableTarget && editableTarget !== element) {
      element = editableTarget;
    }

    // 框架组件族写手（antd/element/arco/tdesign/ud-*）优先认领，按适配器提示排序
    const detected = detectFrameworkWriter(element, field, candidate);
    if (detected) {
      return detected.writer.write(element, value, field, candidate, detected);
    }

    return nativeWriter.write(element, value, field, candidate);
  }


  // 撤销最近一次（或按 runId / fieldIds 指定）自动填写：按写前快照还原原值，
  // 已还原的字段清除自动填写标记。仅触碰本 journal 记录的写入。
  export async function undoAutofill(options = {}) {
    const journal = options.runId != null ? getAutofillJournal(options.runId) : getLatestAutofillJournal();
    if (!journal) {
      return { ok: false, reason: "没有可撤销的填写记录" };
    }
    const result = await undoAutofillJournal(journal, options);
    for (const entry of journal.entries) {
      if (entry.undone && entry.element?.isConnected) {
        clearElementMark(entry.element);
      }
    }
    if (appState.profilePanelVisible) {
      renderProfilePanel();
    }
    return {
      ok: true,
      runId: journal.runId,
      attempted: result.attempted,
      restored: result.restored,
      skipped: result.skipped,
      notes: result.notes
    };
  }