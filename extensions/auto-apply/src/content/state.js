import { appendUniqueText, formatElapsedTime, formatErrorMessage, normalizeAutofillAiReason, normalizeProgressPercent, normalizeText } from "./kernel/utils.js";

// Single mutable run/panel/profile store shared across modules.
// UI renderers register hooks here instead of kernel modules importing ui/* directly.
export const appState = {
  fieldCounter: 0,
  repeatGroupCounter: 0,
  profilePanelVisible: false,
  profilePanelCollapsed: false,
  profilePanel: null,
  profilePanelStateSaveTimer: null,
  profilePanelStateRestored: false,
  currentProfileV2: null,
  currentProfileLoadPromise: null,
  currentSiteAdapter: null,
  sidebarFilter: "",
  activeProfileCategory: "",
  autofillInProgress: false,
  autofillProgress: { active: false, stage: "", percent: 0, detail: "" },
  autofillSummary: null,
  lastAutofillDebug: null,
  autofillRunId: 0,
  autofillProgressTimer: null,
  autofillAiState: createAutofillAiState(),
  renderHooks: { floating: null, panel: null },
  pendingAutofill: null,
  journals: new Map()
};



  export function setAutofillProgress(stage, percent, detail = "", active = true) {
    const normalizedStage = normalizeText(stage || "", 80);
    const now = Date.now();
    const previous = appState.autofillProgress || {};
    const sameStage = previous.active && previous.stage === normalizedStage;
    const step = getAutofillProgressStep(normalizedStage);
    appState.autofillProgress = {
      active: Boolean(active),
      stage: normalizedStage,
      percent: normalizeProgressPercent(percent),
      detail: normalizeText(detail || "", 160),
      stepIndex: step.index,
      stepTotal: step.total,
      stepLabel: step.label,
      startedAt: previous.active && previous.startedAt ? previous.startedAt : now,
      stageStartedAt: sameStage && previous.stageStartedAt ? previous.stageStartedAt : now
    };

    appState.renderHooks.floating?.();
    if (appState.profilePanelVisible) {
      appState.renderHooks.panel?.();
    }
    updateAutofillProgressTimer();
  }


  export function clearAutofillProgress(detail = "") {
    appState.autofillInProgress = false;
    appState.autofillProgress = { active: false, stage: "", percent: 0, detail: normalizeText(detail || "", 160) };
    appState.renderHooks.floating?.();
    if (appState.profilePanelVisible) {
      appState.renderHooks.panel?.();
    }
    updateAutofillProgressTimer();
  }


  export function getAutofillProgressStep(stage) {
    const text = normalizeText(stage || "", 80);
    if (/读取本机资料|开始填写|扫描页面并准备填写/.test(text)) {
      return { index: 1, total: 6, label: "准备本机资料" };
    }
    if (/扫描当前页面/.test(text)) {
      return { index: 2, total: 6, label: "扫描当前页面" };
    }
    if (/整理表单字段|AI 识别表单字段/.test(text)) {
      return { index: 3, total: 6, label: "整理表单字段" };
    }
    if (/AI 匹配字段|本地兜底匹配|匹配本地资料|AI 识别字段|整理匹配结果|匹配完成/.test(text)) {
      return { index: 4, total: 6, label: "匹配你的资料" };
    }
    if (/填写匹配项/.test(text)) {
      return { index: 5, total: 6, label: "填写表单" };
    }
    return { index: 6, total: 6, label: "完成复核" };
  }


  export function updateAutofillProgressTimer() {
    if (appState.autofillProgress.active) {
      if (!appState.autofillProgressTimer) {
        appState.autofillProgressTimer = window.setInterval(() => {
          appState.renderHooks.floating?.();
          if (appState.profilePanelVisible) {
            appState.renderHooks.panel?.();
          }
        }, 1000);
      }
      return;
    }

    if (appState.autofillProgressTimer) {
      window.clearInterval(appState.autofillProgressTimer);
      appState.autofillProgressTimer = null;
    }
  }


  export function createAutofillAiState() {
    return {
      status: "idle",
      attempted: false,
      used: false,
      fallback: false,
      currentPhase: "",
      usedPhases: [],
      fallbackReasons: [],
      notes: []
    };
  }


  export function resetAutofillAiState() {
    appState.autofillAiState = createAutofillAiState();
  }


  export function setAutofillAiTrying(phase) {
    appState.autofillAiState = {
      ...appState.autofillAiState,
      status: "trying",
      attempted: true,
      currentPhase: normalizeText(phase || "AI 优先匹配", 60)
    };
    appState.renderHooks.floating?.();
  }


  export function setAutofillAiUsed(phase) {
    const phaseText = normalizeText(phase || "AI 优先匹配", 60);
    appState.autofillAiState = {
      ...appState.autofillAiState,
      status: appState.autofillAiState.fallback ? "partial" : "used",
      attempted: true,
      used: true,
      currentPhase: "",
      usedPhases: appendUniqueText(appState.autofillAiState.usedPhases || [], phaseText, 60)
    };
    appState.renderHooks.floating?.();
  }


  export function setAutofillAiNoResult(phase, note) {
    const phaseText = normalizeText(phase || "AI 优先匹配", 60);
    const notes = appendUniqueText(appState.autofillAiState.notes || [], note || `${phaseText}未返回可用建议`, 160);
    let status = "no-result";
    if (appState.autofillAiState.used && appState.autofillAiState.fallback) {
      status = "partial";
    } else if (appState.autofillAiState.used) {
      status = "used";
    } else if (appState.autofillAiState.fallback) {
      status = "fallback";
    }
    appState.autofillAiState = {
      ...appState.autofillAiState,
      status,
      attempted: true,
      currentPhase: "",
      notes
    };
    appState.renderHooks.floating?.();
  }


  export function setAutofillAiFallback(phase, error) {
    const phaseText = normalizeText(phase || "AI 优先匹配", 60);
    const reason = formatErrorMessage(error);
    const nextReason = normalizeAutofillAiReason({ phase: phaseText, reason });
    const fallbackReasons = (appState.autofillAiState.fallbackReasons || [])
      .map(normalizeAutofillAiReason)
      .filter((item) => item.phase || item.reason);
    const duplicate = fallbackReasons.some((item) => item.phase === nextReason.phase && item.reason === nextReason.reason);
    appState.autofillAiState = {
      ...appState.autofillAiState,
      status: appState.autofillAiState.used ? "partial" : "fallback",
      attempted: true,
      fallback: true,
      currentPhase: "",
      fallbackReasons: duplicate ? fallbackReasons : [...fallbackReasons, nextReason]
    };
    appState.renderHooks.floating?.();
  }


  export function formatAutofillAiFallbackReasons(state = appState.autofillAiState) {
    const reasons = Array.isArray(state?.fallbackReasons) ? state.fallbackReasons : [];
    return reasons
      .map(normalizeAutofillAiReason)
      .filter((item) => item.phase || item.reason)
      .map((item) => `${item.phase || "AI"}：${item.reason || "未知错误"}`)
      .join("；");
  }


  export function getAutofillAiStatusText(state = appState.autofillAiState) {
    const status = state?.status || "idle";
    const usedPhases = Array.isArray(state?.usedPhases) ? state.usedPhases.filter(Boolean).join("、") : "";
    const fallbackReasons = formatAutofillAiFallbackReasons(state);

    if (status === "trying") {
      return `正在用 AI 优先匹配字段，只发送字段名称，不发送资料值。`;
    }
    if (state?.used && state?.fallback) {
      return `AI 已优先匹配部分字段，本地规则已兜底补齐其余字段${fallbackReasons ? `：${fallbackReasons}` : ""}。`;
    }
    if (state?.used) {
      return `AI 已优先匹配字段${usedPhases ? `（${usedPhases}）` : ""}，资料取值和填写仍在本机完成。`;
    }
    if (state?.fallback) {
      return `AI 不可用，已切换到本地规则兜底${fallbackReasons ? `：${fallbackReasons}` : ""}。`;
    }
    if (status === "no-result" || state?.attempted) {
      return "AI 没有提供可用匹配，本次改用本地规则兜底。";
    }
    return "未调用 AI，本次使用本地规则。";
  }


  export function getAutofillModeBadgeText(state = appState.autofillAiState, progress = appState.autofillProgress) {
    const status = state?.status || "idle";
    const phase = normalizeText(state?.currentPhase || "", 60);
    const stage = normalizeText(progress?.stage || "", 80);
    const localMatching = /本地兜底匹配|匹配本地资料|整理匹配结果|匹配完成/.test(stage);

    if (status === "trying") {
      if (/字段理解/.test(phase)) {
        return "AI · 正在优先匹配字段";
      }
      return "AI · 正在分析页面结构";
    }
    if (state?.used && state?.fallback) {
      return localMatching ? "AI 优先匹配 · 本地规则兜底" : "AI 优先匹配 + 本地规则兜底";
    }
    if (state?.fallback) {
      return localMatching ? "本地规则兜底 · AI 不可用" : "本地规则 · AI 不可用";
    }
    if (status === "no-result" || (state?.attempted && !state?.used && !state?.fallback)) {
      return localMatching ? "本地规则兜底 · AI 无匹配" : "本地规则 · AI 无可用匹配";
    }
    if (state?.used) {
      if (/填写匹配项/.test(stage)) {
        return "本地填写 · AI 不参与填写";
      }
      if (localMatching) {
        return "AI 优先匹配 · 本地整理结果";
      }
      return "AI 优先匹配 · 本地继续处理";
    }
    if (/读取本机资料|开始填写|扫描页面并准备填写/.test(stage)) {
      return "本地规则 · 正在读取资料";
    }
    if (/扫描当前页面/.test(stage)) {
      return "本地规则 · 正在扫描页面";
    }
    if (/整理表单字段/.test(stage)) {
      return "本地规则 · 正在整理字段";
    }
    if (localMatching) {
      return "正在用本地规则匹配";
    }
    if (/填写匹配项/.test(stage)) {
      return "本地填写 · 不自动提交";
    }
    return "本地规则 · 正在处理";
  }


  export function getAutofillCompletionBadgeText(state = appState.autofillAiState) {
    const status = state?.status || "idle";
    if (state?.used && state?.fallback) {
      return "AI 优先匹配 + 本地规则兜底";
    }
    if (state?.used) {
      return "AI 优先匹配 · 本地填写";
    }
    if (state?.fallback) {
      return "本地规则完成 · AI 不可用";
    }
    if (status === "no-result" || state?.attempted) {
      return "本地规则完成 · AI 无建议";
    }
    return "本地规则完成";
  }


  export function sanitizeAutofillAiUsage(aiUsage = {}) {
    const fallbackReasons = Array.isArray(aiUsage.fallbackReasons)
      ? aiUsage.fallbackReasons.map(normalizeAutofillAiReason).filter((item) => item.phase || item.reason)
      : [];
    const usedPhases = Array.isArray(aiUsage.usedPhases)
      ? aiUsage.usedPhases.map((phase) => normalizeText(phase || "", 60)).filter(Boolean)
      : [];
    const notes = Array.isArray(aiUsage.notes)
      ? aiUsage.notes.map((note) => normalizeText(note || "", 160)).filter(Boolean)
      : [];
    const state = {
      status: normalizeText(aiUsage.status || "idle", 40),
      attempted: Boolean(aiUsage.attempted),
      used: Boolean(aiUsage.used),
      fallback: Boolean(aiUsage.fallback),
      currentPhase: normalizeText(aiUsage.currentPhase || "", 60),
      usedPhases,
      fallbackReasons,
      notes
    };
    const fallbackReason = normalizeText(aiUsage.fallbackReason || formatAutofillAiFallbackReasons(state), 260);
    return {
      ...state,
      fallbackReason,
      message: normalizeText(aiUsage.message || getAutofillAiStatusText(state), 300)
    };
  }


  export function getAutofillAiSnapshot() {
    return sanitizeAutofillAiUsage(appState.autofillAiState);
  }


  export function getDisplayedProgressPercent() {
    if (!appState.autofillProgress.active) {
      return 0;
    }
    const startedAt = Number(appState.autofillProgress.startedAt || appState.autofillProgress.stageStartedAt || Date.now());
    const elapsedSeconds = Math.max(0, (Date.now() - startedAt) / 1000);
    const eased = 1 - Math.exp(-elapsedSeconds / 75);
    return Math.min(96, normalizeProgressPercent(eased * 96));
  }


  export function getAutofillProgressTitle() {
    if (!appState.autofillProgress.active) {
      return "";
    }
    const label = appState.autofillProgress.stepLabel || appState.autofillProgress.stage || "处理当前页面";
    return /^正在/.test(label) ? label : `正在${label}`;
  }


  export function getAutofillProgressDetail() {
    if (!appState.autofillProgress.active) {
      return "";
    }
    const detail = appState.autofillProgress.detail || "正在处理当前网页，请勿重复点击。";
    const elapsed = formatElapsedTime(appState.autofillProgress.stageStartedAt);
    const isAiTrying = appState.autofillAiState.status === "trying";
    if (isAiTrying && elapsed) {
      return `${detail}，正在等待 API 响应，已等待 ${elapsed}`;
    }
    if (elapsed) {
      return `${detail}，已处理 ${elapsed}`;
    }
    return detail;
  }


  export function startAutofillRun(stage = "处理中") {
    if (appState.autofillInProgress) {
      return 0;
    }

    appState.autofillInProgress = true;
    appState.autofillRunId += 1;
    appState.autofillSummary = null;
    appState.lastAutofillDebug = null;
    resetAutofillAiState();
    setAutofillProgress(stage, 4, "准备开始", true);
    return appState.autofillRunId;
  }


  export function isCurrentAutofillRun(runId) {
    return Boolean(appState.autofillInProgress && runId && runId === appState.autofillRunId);
  }


  export function getAutofillRuntimeState() {
    return {
      profilePanelVisible: appState.profilePanelVisible,
      profilePanelCollapsed: appState.profilePanelCollapsed,
      sidebarFilter: appState.sidebarFilter,
      activeProfileCategory: appState.activeProfileCategory,
      autofillInProgress: appState.autofillInProgress,
      autofillProgress: { ...appState.autofillProgress },
      autofillSummary: appState.autofillSummary ? { ...appState.autofillSummary } : null,
      autofillAi: getAutofillAiSnapshot()
    };
  }


  export function getAutofillDebugSnapshot() {
    return appState.lastAutofillDebug
      ? {
          ...appState.lastAutofillDebug,
          exportedAt: new Date().toISOString()
        }
      : null;
  }


  export function getProfilePanelStateSnapshot() {
    return {
      profilePanelVisible: appState.profilePanelVisible,
      profilePanelCollapsed: appState.profilePanelCollapsed,
      sidebarFilter: appState.sidebarFilter,
      activeProfileCategory: appState.activeProfileCategory
    };
  }


  export function setAutofillSummary(summary) {
    const failed = Number(summary?.failed || 0);
    const skipped = Number(summary?.skipped || 0);
    appState.autofillSummary = {
      attempted: Number(summary?.attempted || 0),
      filled: Number(summary?.filled || 0),
      failed,
      skipped,
      unmatched: Number(summary?.unmatched || 0),
      unmatchedBlocks: (Array.isArray(summary?.unmatchedBlocks) ? summary.unmatchedBlocks : [])
        .map((label) => normalizeText(label || "", 80))
        .filter(Boolean)
        .slice(0, 6),
      pending: Number(summary?.pending ?? skipped + failed),
      total: Number(summary?.total || 0),
      message: normalizeText(summary?.message || "", 160),
      aiUsage: sanitizeAutofillAiUsage(summary?.aiUsage || getAutofillAiSnapshot())
    };
    appState.renderHooks.floating?.();
  }