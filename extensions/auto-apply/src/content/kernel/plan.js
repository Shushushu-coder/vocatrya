import { SCRIPT_VERSION } from "./constants.js";
import { AUTO_FILL_SECTION_ORDER } from "./data/labels.js";
import { createAiAutofillCandidate, createAutofillCandidate, getFieldMatchLabel, inferFieldLabel, inferMatchSection, isCategoryCompatibleForMapping, normalizeControlKind, scoreAutofillCandidate } from "./match.js";
import { buildProfileCatalogFromEntries, getCurrentProfileEntries } from "./profileModel.js";
import { scanForm } from "./scan.js";
import { normalizeMatchKey, normalizeText, sendRuntimeMessage } from "./utils.js";
import { appState, clearAutofillProgress, getAutofillAiSnapshot, isCurrentAutofillRun, sanitizeAutofillAiUsage, setAutofillAiFallback, setAutofillAiNoResult, setAutofillAiTrying, setAutofillAiUsed, setAutofillProgress, startAutofillRun } from "../state.js";
import { refreshCurrentProfile, renderProfilePanel, setProfilePanelStatus } from "../ui/profilePanel.js";



  export function getScanFieldById(scan, fieldId) {
    const fields = Array.isArray(scan?.fields) ? scan.fields : [];
    return fields.find((field) => field.fieldId === fieldId) || null;
  }


  export function summarizeDebugField(field) {
    const label = field?.inferredLabel || inferFieldLabel(field);
    const category = field?.inferredCategory || inferMatchSection(field);
    return {
      fieldId: field?.fieldId || "",
      label: normalizeText(label || "", 120),
      category: normalizeText(category || "", 80),
      type: normalizeText(field?.type || "", 40),
      canFill: Boolean(field?.canFill),
      hasCurrentValue: Boolean(field?.hasCurrentValue),
      required: Boolean(field?.required),
      placeholder: normalizeText(field?.placeholder || "", 80),
      section: normalizeText(field?.section || "", 120),
      groupText: normalizeText(field?.groupText || "", 160),
      repeatGroupId: normalizeText(field?.repeatGroupId || "", 60),
      repeatGroupIndex: Number(field?.repeatGroupIndex || 0)
    };
  }


  export function summarizeDebugCandidate(candidate) {
    return {
      fieldId: candidate.fieldId,
      fieldLabel: normalizeText(candidate.fieldLabel || "", 120),
      fieldCategory: normalizeText(candidate.fieldCategory || "", 80),
      sourceLabel: normalizeText(candidate.sourceLabel || "", 120),
      sourceCategory: normalizeText(candidate.sourceCategory || "", 80),
      sourceSubsection: normalizeText(candidate.sourceSubsection || "", 120),
      sourceItemId: normalizeText(candidate.sourceItemId || "", 160),
      itemOccurrenceIndex: Number(candidate.sourceItemOccurrenceIndex || 0),
      score: Number(candidate.score || 0),
      confidence: Number(candidate.confidence || 0),
      writeMode: candidate.writeMode || "",
      mappingSource: candidate.mappingSource || "",
      shouldAutoFill: Boolean(candidate.shouldAutoFill),
      canAutoFill: Boolean(candidate.canAutoFill),
      alreadyMatches: Boolean(candidate.alreadyMatches),
      hasCurrentValue: Boolean(candidate.field?.hasCurrentValue),
      warning: normalizeText(candidate.warning || "", 180),
      reason: normalizeText(candidate.reason || "", 180)
    };
  }


  export function summarizeDebugResult(result) {
    return {
      id: result?.id || "",
      ok: Boolean(result?.ok),
      note: normalizeText(result?.note || "", 180)
    };
  }


  export function updateAutofillDebugPlan(plan, meta = {}) {
    if (!plan) {
      return;
    }

    const candidates = Array.isArray(plan.candidates) ? plan.candidates.map(summarizeDebugCandidate) : [];
    const fields = Array.isArray(plan.scan?.fields) ? plan.scan.fields.map(summarizeDebugField) : [];
    const autoFillCount = candidates.filter((candidate) => candidate.shouldAutoFill).length;
    const confirmCount = candidates.filter((candidate) => !candidate.shouldAutoFill && candidate.canAutoFill).length;
    const ignoredCount = Math.max(0, candidates.length - autoFillCount - confirmCount);
    const aiUsage = sanitizeAutofillAiUsage(meta.aiUsage || getAutofillAiSnapshot());

    appState.lastAutofillDebug = {
      version: SCRIPT_VERSION,
      page: {
        url: plan.page?.url || location.href,
        title: plan.page?.title || document.title,
        hostname: plan.page?.hostname || location.hostname
      },
      generatedAt: new Date().toISOString(),
      mappingSource: plan.mappingSource || "",
      aiStatus: normalizeText(meta.aiStatus || aiUsage.message || "", 300),
      aiUsage,
      scan: {
        fieldCount: fields.length,
        expandedEditCards: Number(plan.scan?.expandedEditCards || 0),
        siteAdapter: plan.scan?.siteAdapter || null,
        fields
      },
      counts: {
        candidates: candidates.length,
        autoFill: autoFillCount,
        needsConfirm: confirmCount,
        ignored: ignoredCount
      },
      candidates,
      summary: null,
      results: []
    };
  }


  export function updateAutofillDebugResults(summary, results) {
    if (!appState.lastAutofillDebug) {
      appState.lastAutofillDebug = {
        version: SCRIPT_VERSION,
        page: {
          url: location.href,
          title: document.title,
          hostname: location.hostname
        },
        generatedAt: new Date().toISOString(),
        counts: {},
        candidates: [],
        results: []
      };
    }

    appState.lastAutofillDebug.summary = {
      attempted: Number(summary?.attempted || 0),
      filled: Number(summary?.filled || 0),
      failed: Number(summary?.failed || 0),
      skipped: Number(summary?.skipped || 0),
      unmatched: Number(summary?.unmatched || 0),
      unmatchedBlocks: (Array.isArray(summary?.unmatchedBlocks) ? summary.unmatchedBlocks : []).slice(0, 12),
      pending: Number(summary?.pending ?? Number(summary?.failed || 0) + Number(summary?.skipped || 0)),
      total: Number(summary?.total || 0),
      message: normalizeText(summary?.message || "", 160),
      aiUsage: sanitizeAutofillAiUsage(summary?.aiUsage || getAutofillAiSnapshot())
    };
    appState.lastAutofillDebug.aiUsage = sanitizeAutofillAiUsage(summary?.aiUsage || appState.lastAutofillDebug.aiUsage || getAutofillAiSnapshot());
    appState.lastAutofillDebug.aiStatus = appState.lastAutofillDebug.aiUsage.message;
    appState.lastAutofillDebug.results = Array.isArray(results) ? results.map(summarizeDebugResult) : [];
    appState.lastAutofillDebug.finishedAt = new Date().toISOString();
  }


  export function getAutofillCandidateSectionRank(category) {
    const index = AUTO_FILL_SECTION_ORDER.indexOf(category);
    return index === -1 ? 999 : index;
  }


  export function compareAutofillCandidates(leftCandidate, rightCandidate) {
    const leftRank = getAutofillCandidateSectionRank(leftCandidate.fieldCategory);
    const rightRank = getAutofillCandidateSectionRank(rightCandidate.fieldCategory);
    if (leftRank !== rightRank) {
      return leftRank - rightRank;
    }
    return Number(rightCandidate.score || 0) - Number(leftCandidate.score || 0);
  }


  export function buildAutofillPlan(scan, profileEntries) {
    const entries = Array.isArray(profileEntries) ? profileEntries : getCurrentProfileEntries();
    const visibleFields = Array.isArray(scan?.fields) ? scan.fields.filter((field) => field && field.canFill) : [];
    const fieldCounters = new Map();
    const fieldTotals = new Map();
    const repeatGroupOrders = new Map();
    const enrichedFields = visibleFields.map((field) => {
      const fieldLabel = inferFieldLabel(field);
      const fieldCategory = inferMatchSection(field);
      const occurrenceKey = `${fieldCategory || "未分类"}|${normalizeMatchKey(fieldLabel) || field.fieldId}`;
      fieldTotals.set(occurrenceKey, (fieldTotals.get(occurrenceKey) || 0) + 1);
      field.inferredLabel = fieldLabel;
      field.inferredCategory = fieldCategory;
      field.occurrenceKey = occurrenceKey;
      field.matchLabel = getFieldMatchLabel(field, fieldLabel);
      field.repeatGroupIndex = 0;
      if (field.repeatGroupId) {
        const categoryKey = fieldCategory || "未分类";
        let orderMap = repeatGroupOrders.get(categoryKey);
        if (!orderMap) {
          orderMap = new Map();
          repeatGroupOrders.set(categoryKey, orderMap);
        }
        if (!orderMap.has(field.repeatGroupId)) {
          orderMap.set(field.repeatGroupId, orderMap.size + 1);
        }
        field.repeatGroupIndex = orderMap.get(field.repeatGroupId);
      }
      return field;
    });
    const candidates = [];

    for (const field of enrichedFields) {
      const fieldLabel = field.inferredLabel || inferFieldLabel(field);
      const fieldCategory = field.inferredCategory || inferMatchSection(field);
      const nextOccurrenceIndex = (fieldCounters.get(field.occurrenceKey) || 0) + 1;
      fieldCounters.set(field.occurrenceKey, nextOccurrenceIndex);
      field.fieldOccurrenceIndex = nextOccurrenceIndex;
      field.fieldOccurrenceTotal = fieldTotals.get(field.occurrenceKey) || 1;
      let bestEntry = null;
      let bestScore = -9999;

      for (const entry of entries) {
        if (!entry?.hasValue) {
          continue;
        }

        const score = scoreAutofillCandidate(field, entry, fieldLabel, fieldCategory);
        if (score > bestScore) {
          bestScore = score;
          bestEntry = entry;
        }
      }

      if (!bestEntry || bestScore < 18) {
        continue;
      }

      const candidate = createAutofillCandidate(field, bestEntry, bestScore);
      if (!candidate.value) {
        continue;
      }
      candidates.push(candidate);
    }

    candidates.sort(compareAutofillCandidates);

    const unmatchedBlocks = collectUnmatchedRepeatBlocks(enrichedFields, candidates, entries);

    return {
      createdAt: new Date().toISOString(),
      mappingSource: "本地规则",
      page: {
        url: scan?.url || "",
        title: scan?.title || "",
        hostname: scan?.hostname || ""
      },
      scan,
      entries,
      candidates,
      unmatchedBlocks,
      autoFillIds: new Set(candidates.filter((candidate) => candidate.shouldAutoFill).map((candidate) => candidate.id))
    };
  }


  export function collectUnmatchedRepeatBlocks(fields, candidates, entries) {
    const candidateFieldIds = new Set((candidates || []).map((candidate) => candidate.fieldId));
    const groups = new Map();
    for (const field of fields || []) {
      const groupIndex = Number(field?.repeatGroupIndex || 0);
      if (!field?.repeatGroupId || groupIndex <= 0) {
        continue;
      }
      if (!groups.has(field.repeatGroupId)) {
        groups.set(field.repeatGroupId, {
          category: field.inferredCategory || "",
          groupIndex,
          fieldIds: []
        });
      }
      groups.get(field.repeatGroupId).fieldIds.push(field.fieldId);
    }

    const repeatCapableCategory =
      /教育经历|实习经历|工作经历|项目经历|家庭信息|奖惩|获奖|证书|专利|论文|培训|社会实践|绩效|语言|技能|科研|志愿|社会兼职|学生工作/;
    const blocks = [];
    for (const [groupId, group] of groups) {
      if (group.fieldIds.some((fieldId) => candidateFieldIds.has(fieldId))) {
        continue;
      }
      if (group.category && !repeatCapableCategory.test(group.category)) {
        continue;
      }
      const hasMatchingItem = (entries || []).some(
        (entry) =>
          entry?.hasValue &&
          Number(entry.itemOccurrenceIndex || 0) === group.groupIndex &&
          isCategoryCompatibleForMapping(group.category, entry.category)
      );
      if (hasMatchingItem) {
        continue;
      }
      blocks.push({
        groupId,
        category: group.category,
        groupIndex: group.groupIndex,
        fieldIds: group.fieldIds,
        label: `${group.category || "未分类"}第 ${group.groupIndex} 块`
      });
    }
    return blocks;
  }


  export function sortAutofillCandidates(candidates) {
    return candidates.slice().sort(compareAutofillCandidates);
  }


  export function cloneLocalFallbackCandidate(candidate) {
    return {
      ...candidate,
      mappingSource: "本地规则兜底"
    };
  }


  export function shouldFallbackToLocalCandidate(aiCandidate, localCandidate) {
    if (!aiCandidate || !localCandidate) {
      return false;
    }
    if (aiCandidate.shouldAutoFill) {
      return false;
    }
    if (aiCandidate.confidence >= 0.58) {
      return false;
    }
    if (localCandidate.shouldAutoFill && localCandidate.score >= 55) {
      return true;
    }
    if (!aiCandidate.canAutoFill && localCandidate.canAutoFill && localCandidate.score >= 45) {
      return true;
    }
    return false;
  }


  export function buildAiFirstPlan(localPlan, aiCandidates, notes = []) {
    if (!localPlan || !Array.isArray(aiCandidates) || aiCandidates.length === 0) {
      return localPlan;
    }

    const selectedByFieldId = new Map();
    const localByFieldId = new Map((localPlan.candidates || []).map((candidate) => [candidate.fieldId, candidate]));
    let aiPrimaryCount = 0;
    let localFallbackCount = 0;

    for (const aiCandidate of aiCandidates) {
      const localCandidate = localByFieldId.get(aiCandidate.fieldId);
      if (shouldFallbackToLocalCandidate(aiCandidate, localCandidate)) {
        selectedByFieldId.set(aiCandidate.fieldId, cloneLocalFallbackCandidate(localCandidate));
        localFallbackCount += 1;
        continue;
      }
      selectedByFieldId.set(aiCandidate.fieldId, aiCandidate);
      aiPrimaryCount += 1;
    }

    for (const localCandidate of localPlan.candidates || []) {
      if (selectedByFieldId.has(localCandidate.fieldId)) {
        continue;
      }
      selectedByFieldId.set(localCandidate.fieldId, cloneLocalFallbackCandidate(localCandidate));
      localFallbackCount += 1;
    }

    const candidates = sortAutofillCandidates(Array.from(selectedByFieldId.values()));
    const unmatchedBlocks = collectUnmatchedRepeatBlocks(localPlan.scan?.fields, candidates, localPlan.entries);
    return {
      ...localPlan,
      mappingSource: localFallbackCount > 0 ? "AI 优先 + 本地规则兜底" : "AI 优先匹配",
      aiNotes: notes,
      aiPrimaryCount,
      localFallbackCount,
      candidates,
      unmatchedBlocks,
      autoFillIds: new Set(candidates.filter((candidate) => candidate.shouldAutoFill).map((candidate) => candidate.id))
    };
  }


  export function buildPlanMatchSummary(plan) {
    const aiPrimaryCount = Number(plan?.aiPrimaryCount || 0);
    const localFallbackCount = Number(plan?.localFallbackCount || 0);
    if (plan?.mappingSource === "AI 优先 + 本地规则兜底") {
      return `AI 优先匹配 ${aiPrimaryCount} 项，本地规则兜底 ${localFallbackCount} 项`;
    }
    if (plan?.mappingSource === "AI 优先匹配") {
      return `AI 优先匹配 ${aiPrimaryCount} 项`;
    }
    if (plan?.mappingSource === "AI 表单字段识别 + 本地规则") {
      return "AI 已识别表单结构，本地规则完成字段匹配";
    }
    return "本地规则完成字段匹配";
  }


  export async function enhancePlanWithAi(scan, localPlan) {
    const entries = Array.isArray(localPlan?.entries) ? localPlan.entries : getCurrentProfileEntries();
    const profileCatalog = buildProfileCatalogFromEntries(entries);
    if (profileCatalog.fields.length === 0) {
      return { plan: localPlan };
    }

    setAutofillAiTrying("字段理解");
    setAutofillProgress("AI 匹配字段", 76, "正在用 AI 优先匹配页面字段，本地规则会兜底剩余字段");
    setProfilePanelStatus("正在用 AI 优先匹配页面字段，只发送字段名称，不发送资料值...");
    const response = await sendRuntimeMessage({
      type: "OJAF_MAP_FIELDS",
      payload: {
        scan,
        profileCatalog
      }
    });

    const mappings = Array.isArray(response?.mappings) ? response.mappings : [];
    const aiCandidates = mappings
      .map((mapping) => createAiAutofillCandidate(mapping, scan, entries))
      .filter(Boolean);
    if (aiCandidates.length === 0) {
      setAutofillAiNoResult("字段理解", "AI 未返回可用字段匹配");
      setAutofillProgress("本地兜底匹配", 82, "AI 未返回可用匹配，正在切换本地规则兜底");
      return {
        plan: localPlan
      };
    }

    const enhancedPlan = buildAiFirstPlan(localPlan, aiCandidates, response?.notes || []);
    setAutofillAiUsed("字段理解");
    setAutofillProgress("AI 匹配字段", 86, buildPlanMatchSummary(enhancedPlan));

    return {
      plan: enhancedPlan
    };
  }


  export async function enhanceScanWithAi(scan) {
    try {
      setAutofillAiTrying("表单字段识别");
      setAutofillProgress("AI 识别表单字段", 50, "正在识别字段名称和控件类型");
      setProfilePanelStatus("正在用 AI 识别表单结构，只发送字段信息...");
      const response = await sendRuntimeMessage({
        type: "OJAF_ANALYZE_PAGE_STRUCTURE",
        payload: {
          scan
        }
      });

      const hints = Array.isArray(response?.fieldHints) ? response.fieldHints : [];
      if (hints.length === 0) {
        setAutofillAiNoResult("表单字段识别", "AI 未返回可用字段建议");
        setAutofillProgress("整理表单字段", 60, "AI 没有提供可用建议，继续使用本地规则兜底");
        return { scan };
      }

      const fieldMap = new Map((scan.fields || []).map((field) => [field.fieldId, field]));
      for (const hint of hints) {
        const field = fieldMap.get(hint.fieldId);
        if (!field) {
          continue;
        }
        if (hint.label && (!field.label || field.label.length < 2 || (hint.confidence >= 0.68 && hint.label.length < field.label.length))) {
          field.label = hint.label;
        }
        if (hint.section && (!field.section || field.section.length < 2 || (hint.confidence >= 0.68 && hint.section.length < field.section.length))) {
          field.section = hint.section;
        }
        if (hint.controlKind && hint.controlKind !== "unknown") {
          field.type = normalizeControlKind(field.type, hint.controlKind);
        }
        field.aiHint = {
          confidence: hint.confidence,
          note: hint.note
        };
      }

      setAutofillAiUsed("表单字段识别");
      setAutofillProgress("AI 识别表单字段", 60, `已识别 ${hints.length} 项`);

      return {
        scan: {
          ...scan,
          fields: Array.from(fieldMap.values()),
          aiStructure: {
            siteType: response.siteType || "generic",
            confidence: response.confidence || 0,
            notes: response.notes || []
          }
        }
      };
    } catch (error) {
      setAutofillAiFallback("表单字段识别", error);
      setAutofillProgress("整理表单字段", 58, "AI 不可用，已使用本地规则继续");
      setProfilePanelStatus("AI 不可用，已使用本地规则继续识别表单字段。");
      return {
        scan
      };
    }
  }


  export async function generateAutofillPlan(options = {}) {
    const ownsRun = !options.continueRun;
    let runId = Number(options.runId || 0);

    if (ownsRun) {
      runId = startAutofillRun("扫描页面并准备填写");
      if (!runId) {
        setProfilePanelStatus("当前已有扫描任务在运行，请稍候。", true);
        return { ok: false, reason: "busy" };
      }
    } else if (!isCurrentAutofillRun(runId)) {
      return { ok: false, reason: "busy" };
    }

    try {
      setAutofillProgress("读取本机资料", 8, "本地读取简历资料");
      await refreshCurrentProfile({ force: true });
      setAutofillProgress("扫描当前页面", 24, "本地扫描页面字段并展开可编辑区域");
      setProfilePanelStatus("正在本地扫描当前页面并准备自动填写...");
      const baseScan = await scanForm();
      setAutofillProgress("整理表单字段", 42, `本地已发现 ${baseScan.fields.length} 个可见字段`);
      const aiStructure = await enhanceScanWithAi(baseScan);
      const scan = aiStructure.scan || baseScan;
      const localPlan = buildAutofillPlan(scan);
      let plan = localPlan;

      try {
        const aiResult = await enhancePlanWithAi(scan, localPlan);
        plan = aiResult.plan || plan;
      } catch (error) {
        setAutofillAiFallback("字段理解", error);
        setAutofillProgress("本地兜底匹配", 84, `AI 不可用，正在用本地规则兜底 ${scan.fields.length} 个字段`);
      }

      if (plan.mappingSource === "本地规则" && (appState.autofillAiState.usedPhases || []).includes("表单字段识别")) {
        plan = {
          ...plan,
          mappingSource: "AI 表单字段识别 + 本地规则"
        };
      }

      const aiUsage = getAutofillAiSnapshot();
      const aiStatus = aiUsage.message;
      setAutofillProgress("整理匹配结果", 90, `${buildPlanMatchSummary(plan)}，共匹配 ${plan.candidates.length} 项`);
      updateAutofillDebugPlan(plan, { aiStatus, aiUsage });

      const autoFillCount = plan.autoFillIds.size;
      setProfilePanelStatus(
        plan.candidates.length > 0
          ? `${aiStatus} ${buildPlanMatchSummary(plan)}，共匹配 ${plan.candidates.length} 项，将自动填写 ${autoFillCount} 项。`
          : `${aiStatus} 没有找到可自动匹配的字段。`
      );
      setAutofillProgress("匹配完成", 90, `${buildPlanMatchSummary(plan)}，准备自动填写当前网页`);
      return {
        ok: true,
        plan,
        aiStatus,
        aiUsage,
        aiUsed: aiUsage.used,
        aiFallbackReason: aiUsage.fallbackReason,
        autoFillCount
      };
    } catch (error) {
      renderProfilePanel();
      setProfilePanelStatus(`准备填写失败：${error.message}`, true);
      return { ok: false, reason: error.message };
    } finally {
      if (ownsRun) {
        clearAutofillProgress();
      }
    }
  }