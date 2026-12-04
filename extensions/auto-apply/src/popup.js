const els = {
  status: document.getElementById("status"),
  openOptions: document.getElementById("openOptions"),
  startAutofillBtn: document.getElementById("startAutofillBtn"),
  previewAutofillBtn: document.getElementById("previewAutofillBtn"),
  previewFields: document.getElementById("previewFields"),
  confirmAutofillBtn: document.getElementById("confirmAutofillBtn"),
  undoAutofillBtn: document.getElementById("undoAutofillBtn"),
  showProfilePanelBtn: document.getElementById("showProfilePanelBtn"),
  clearMarksBtn: document.getElementById("clearMarksBtn"),
  vocatryaStatus: document.getElementById("vocatryaStatus"),
  syncVocatryaBtn: document.getElementById("syncVocatryaBtn")
};

const DEFAULT_START_LABEL = els.startAutofillBtn.textContent;

els.openOptions.addEventListener("click", () => chrome.runtime.openOptionsPage());
els.startAutofillBtn.addEventListener("click", () => {
  void startAutofill();
});
els.previewAutofillBtn.addEventListener("click", () => {
  void previewAutofill();
});
els.confirmAutofillBtn.addEventListener("click", () => {
  void confirmAutofill();
});
els.undoAutofillBtn.addEventListener("click", () => {
  void undoAutofill();
});
els.showProfilePanelBtn.addEventListener("click", () => {
  void showProfilePanel();
});
els.clearMarksBtn.addEventListener("click", () => {
  void clearMarks();
});
els.syncVocatryaBtn?.addEventListener("click", () => {
  void syncVocatryaProfile();
});

initialize();

async function initialize() {
  try {
    setStatus("点击开始填写后，右下角会实时显示当前是本地规则还是 AI；AI 不可用也能继续用本地规则填写。");
    await Promise.allSettled([syncVocatryaStatus()]);
    await syncRuntimeState();
  } catch (error) {
    setStatus(`读取页面失败：${error.message}`, true);
  }
}

async function syncRuntimeState(options = {}) {
  try {
    const response = await sendToActiveTab({ type: "OJAF_GET_RUNTIME_STATE" });
    applyRuntimeState(response?.data || {}, options);
  } catch {
    els.startAutofillBtn.disabled = false;
    els.startAutofillBtn.textContent = DEFAULT_START_LABEL;
  }
}

function applyRuntimeState(state = {}, options = {}) {
  const busy = Boolean(state.autofillInProgress);
  els.startAutofillBtn.disabled = busy;
  els.startAutofillBtn.textContent = busy ? "扫描中..." : DEFAULT_START_LABEL;
  els.previewAutofillBtn.disabled = busy;
  if (busy) {
    els.confirmAutofillBtn.hidden = true;
  }

  if (options.updateStatus === false) {
    return;
  }

  if (busy) {
    const progress = state.autofillProgress || {};
    const stageLabel = progress.stepLabel || progress.stage || "处理当前页面";
    const stage = /^正在/.test(stageLabel) ? stageLabel : `正在${stageLabel}`;
    const elapsed = formatElapsedTime(progress.stageStartedAt);
    const aiNote = formatRuntimeAiNote(state.autofillAi || {}, elapsed);
    setStatus(`当前${stage}，请勿重复点击。页面右下角会显示进度。${aiNote}`);
    return;
  }

  if (state.autofillSummary) {
    const summary = state.autofillSummary;
    setStatus(`上次填写：已填写 ${summary.filled || 0} 项，待处理 ${getPendingCount(summary)} 项。${formatUnmatchedNote(summary)}${formatAiCompletionNote(summary.aiUsage || state.autofillAi || {})}`);
  }
}

async function showProfilePanel() {
  try {
    await sendToActiveTab({ type: "OJAF_SHOW_PROFILE_PANEL" });
    setStatus("已打开资料面板。");
    await syncRuntimeState({ updateStatus: false });
  } catch (error) {
    setStatus(`打开失败：${error.message}`, true);
  }
}

async function startAutofill() {
  try {
    els.startAutofillBtn.disabled = true;
    els.startAutofillBtn.textContent = "扫描中...";
    setStatus("正在开始填写；右下角会显示当前是本地规则还是 AI。");
    const response = await sendToActiveTab({ type: "OJAF_START_AUTOFILL" });
    const data = response?.data || {};
    if (data.ok) {
      if (data.filled != null) {
        setStatus(`已完成一键填写：已填写 ${data.filled || 0} 项，待处理 ${getPendingCount(data)} 项。${formatUnmatchedNote(data)}${formatAiCompletionNote(data.aiUsage || {})}`);
      } else {
        setStatus("已完成扫描处理。页面上的橙色标记需要手动处理，也可以打开资料面板查看和复制资料。");
      }
    } else if (data.reason === "cancelled") {
      setStatus("已取消填写。");
    } else if (data.reason === "no candidates") {
      setStatus(`没有找到可自动填写的字段。${formatUnmatchedNote(data)}橙色标记需要手动处理，也可以打开资料面板查看和复制资料。${formatAiCompletionNote(data.aiUsage || {})}`);
    } else if (data.reason === "busy") {
      setStatus("当前已有扫描任务在运行，请稍候。", true);
    } else if (data.reason) {
      setStatus(`开始填写未完成：${data.reason}`, true);
    } else {
      setStatus("已开始处理一键填写。");
    }
    await syncRuntimeState({ updateStatus: false });
  } catch (error) {
    setStatus(`开始填写失败：${error.message}`, true);
    await syncRuntimeState({ updateStatus: false });
  }
}

function formatPreviewFieldLine(field) {
  const label = field.label || field.candidateId || "字段";
  const value = String(field.value ?? "").slice(0, 24);
  const current = String(field.currentValue ?? "").slice(0, 16);
  if (field.alreadyMatches) {
    return `${label}：已是资料值`;
  }
  return current ? `${label}：${current} → ${value}` : `${label}：→ ${value}`;
}

function hidePreviewChecklist() {
  els.previewFields.hidden = true;
  els.previewFields.replaceChildren();
}

function getSelectedPreviewCandidateIds() {
  return Array.from(els.previewFields.querySelectorAll("input[type='checkbox']"))
    .filter((input) => input.checked)
    .map((input) => input.dataset.candidateId)
    .filter(Boolean);
}

function updateConfirmSelectionLabel() {
  const total = els.previewFields.querySelectorAll("input[type='checkbox']").length;
  const selected = getSelectedPreviewCandidateIds().length;
  els.confirmAutofillBtn.textContent = total ? `确认填写（已选 ${selected}/${total} 项）` : "确认填写";
}

function renderPreviewChecklist(fields) {
  els.previewFields.replaceChildren();
  for (const field of fields) {
    const option = document.createElement("label");
    option.className = "preview-field-option";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = true;
    checkbox.dataset.candidateId = field.candidateId || "";
    checkbox.addEventListener("change", updateConfirmSelectionLabel);
    const text = document.createElement("span");
    text.className = "preview-field-text";
    text.textContent = formatPreviewFieldLine(field);
    option.append(checkbox, text);
    els.previewFields.append(option);
  }
  els.previewFields.hidden = fields.length === 0;
  updateConfirmSelectionLabel();
}

async function previewAutofill() {
  try {
    els.previewAutofillBtn.disabled = true;
    els.previewAutofillBtn.textContent = "预览中...";
    els.confirmAutofillBtn.hidden = true;
    hidePreviewChecklist();
    setStatus("正在本地生成填写预览，不会写入页面。");
    const response = await sendToActiveTab({ type: "OJAF_PREVIEW_AUTOFILL" });
    const data = response?.data || {};
    if (data.ok && data.preview) {
      const preview = data.preview;
      const fields = Array.isArray(preview.fields) ? preview.fields : [];
      const willFill = fields.filter((field) => field.willFill);
      if (!willFill.length) {
        const unmatchedNote = preview.counts?.unmatchedBlocks
          ? `，另有 ${preview.counts.unmatchedBlocks} 个重复块无匹配资料条目`
          : "";
        setStatus(`预览完成：没有可自动填写的字段${unmatchedNote}。`);
        return;
      }
      const lines = willFill.slice(0, 6).map(formatPreviewFieldLine);
      const more = willFill.length > lines.length ? ` 等 ${willFill.length} 项` : ` 共 ${willFill.length} 项`;
      setStatus(`预览${more}：${lines.join("；")}。可取消勾选不需要的字段，点击“确认填写”后才会写入页面。`);
      renderPreviewChecklist(willFill);
      els.confirmAutofillBtn.hidden = false;
      return;
    }
    if (data.reason === "busy") {
      setStatus("当前已有扫描任务在运行，请稍候。", true);
    } else {
      setStatus(`生成预览未完成：${data.reason || "未知原因"}`, true);
    }
  } catch (error) {
    setStatus(`生成预览失败：${error.message}`, true);
  } finally {
    els.previewAutofillBtn.disabled = false;
    els.previewAutofillBtn.textContent = "预览填写内容";
    await syncRuntimeState({ updateStatus: false });
  }
}

async function confirmAutofill() {
  try {
    els.confirmAutofillBtn.disabled = true;
    els.confirmAutofillBtn.textContent = "填写中...";
    setStatus("正在把预览内容写入页面。");
    const total = els.previewFields.querySelectorAll("input[type='checkbox']").length;
    const selectedCandidateIds = getSelectedPreviewCandidateIds();
    if (total && !selectedCandidateIds.length) {
      setStatus("请至少勾选一个预览字段后再确认填写。", true);
      return;
    }
    const response = await sendToActiveTab({
      type: "OJAF_CONFIRM_AUTOFILL",
      selectedCandidateIds: total ? selectedCandidateIds : undefined
    });
    const data = response?.data || {};
    if (data.ok) {
      setStatus(`已完成确认填写：已填写 ${data.filled || 0} 项，待处理 ${getPendingCount(data)} 项。${formatUnmatchedNote(data)}${formatAiCompletionNote(data.aiUsage || {})}`);
    } else if (data.reason === "no pending preview") {
      setStatus("预览已失效，请重新预览后再确认。", true);
    } else if (data.reason === "busy") {
      setStatus("当前已有填写任务在运行，请稍候。", true);
    } else {
      setStatus(`确认填写未完成：${data.reason || "未知原因"}`, true);
    }
  } catch (error) {
    setStatus(`确认填写失败：${error.message}`, true);
  } finally {
    els.confirmAutofillBtn.hidden = true;
    els.confirmAutofillBtn.disabled = false;
    els.confirmAutofillBtn.textContent = "确认填写";
    hidePreviewChecklist();
    await syncRuntimeState({ updateStatus: false });
  }
}

async function undoAutofill() {
  try {
    els.undoAutofillBtn.disabled = true;
    els.undoAutofillBtn.textContent = "撤销中...";
    const response = await sendToActiveTab({ type: "OJAF_UNDO_AUTOFILL" });
    const data = response?.data || {};
    if (data.ok) {
      const skippedNote = data.skipped ? `，${data.skipped} 项需人工核对` : "";
      setStatus(`已撤销上次填写：还原 ${data.restored || 0} 项${skippedNote}，已还原字段的自动填写标记已清除。`);
    } else {
      setStatus(data.reason || "没有可撤销的填写记录。", true);
    }
  } catch (error) {
    setStatus(`撤销失败：${error.message}`, true);
  } finally {
    els.undoAutofillBtn.disabled = false;
    els.undoAutofillBtn.textContent = "撤销上次填写";
    await syncRuntimeState({ updateStatus: false });
  }
}

async function clearMarks() {
  try {
    await sendToActiveTab({ type: "OJAF_CLEAR_MARKS" });
    setStatus("已清除颜色标记，不会修改表单内容。");
    await syncRuntimeState({ updateStatus: false });
  } catch (error) {
    setStatus(`清除失败：${error.message}`, true);
  }
}

async function syncVocatryaStatus() {
  try {
    const result = await sendRuntimeMessage({
      type: "OJAF_VOCATRYA_STATUS",
      payload: { live: true }
    });
    renderVocatryaStatus(result?.state || { connected: false });
  } catch {
    renderVocatryaStatus({ connected: false, checkError: true });
  }
}

async function syncVocatryaProfile() {
  els.syncVocatryaBtn.disabled = true;
  els.syncVocatryaBtn.textContent = "同步中...";
  try {
    const result = await sendRuntimeMessage({ type: "OJAF_VOCATRYA_SYNC" });
    renderVocatryaStatus(result?.state || { connected: false });
    setStatus("已从 Vocatrya 同步资料。开始填写时会使用最新同步副本。");
  } catch (error) {
    setStatus(`同步失败：${error.message}`, true);
  } finally {
    await syncVocatryaStatus();
    els.syncVocatryaBtn.textContent = "同步资料";
  }
}

function formatVocatryaTime(iso) {
  if (!iso) {
    return "";
  }
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString("zh-CN", { hour12: false });
}

function renderVocatryaStatus(state = {}) {
  if (!els.vocatryaStatus) {
    return;
  }
  els.vocatryaStatus.classList.toggle("error", false);
  els.vocatryaStatus.classList.toggle("is-new", false);
  els.syncVocatryaBtn.hidden = !state.connected;
  els.syncVocatryaBtn.disabled = false;

  if (!state.connected) {
    els.vocatryaStatus.textContent = state.checkError
      ? "读取连接状态失败，可在设置页查看 Vocatrya 连接。"
      : "未连接 Vocatrya；当前使用本机维护或手动导入的资料。";
    return;
  }
  if (state.syncStatus === "revoked" || state.lastCheckStatus === "revoked") {
    els.vocatryaStatus.textContent = "授权已撤销，插件不能继续获取资料；可在设置页重新配对。";
    els.vocatryaStatus.classList.add("error");
    els.syncVocatryaBtn.disabled = true;
    return;
  }
  if (state.lastCheckStatus === "unreachable") {
    els.vocatryaStatus.textContent = "已连接 Vocatrya 但应用暂未响应；仍可使用上次同步副本。";
    els.vocatryaStatus.classList.add("is-new");
    return;
  }
  if (
    state.remoteUpdatedAt &&
    state.syncedProfileUpdatedAt &&
    state.remoteUpdatedAt > state.syncedProfileUpdatedAt
  ) {
    els.vocatryaStatus.textContent = "已连接 Vocatrya，应用内资料有更新，可重新同步。";
    els.vocatryaStatus.classList.add("is-new");
    return;
  }
  if (state.lastSyncAt) {
    els.vocatryaStatus.textContent = `已连接 Vocatrya，上次同步 ${formatVocatryaTime(state.lastSyncAt)}。`;
    return;
  }
  els.vocatryaStatus.textContent = "已连接 Vocatrya，尚未同步资料。";
}

function formatRuntimeAiNote(aiUsage = {}, elapsed = "") {
  const status = aiUsage.status || "";
  if (status === "trying") {
    return ` 正在用 AI 辅助识别字段，资料值不会发送${elapsed ? `，已等待 ${elapsed}` : ""}。`;
  }
  if (aiUsage.used && aiUsage.fallback) {
    return " AI 辅助识别了部分字段，其余已用本地规则继续。";
  }
  if (aiUsage.used) {
    return " AI 已辅助识别字段，具体填写仍在本机完成。";
  }
  if (aiUsage.fallback) {
    return " AI 不可用，已使用本地规则继续。";
  }
  if (status === "no-result" || aiUsage.attempted) {
    return " AI 没有提供可用建议，继续使用本地规则。";
  }
  return " 如果配置了 AI，会辅助识别字段；否则使用本地规则。";
}

function formatAiCompletionNote(aiUsage = {}) {
  if (aiUsage.used && aiUsage.fallback) {
    return "本次 AI 辅助识别了部分字段，其余使用本地规则完成。";
  }
  if (aiUsage.used) {
    return "本次 AI 辅助识别字段，具体填写在本机完成。";
  }
  if (aiUsage.fallback) {
    return "本次使用本地规则完成；AI 不可用。";
  }
  if (aiUsage.status === "no-result" || aiUsage.attempted) {
    return "本次 AI 没有提供可用建议，实际使用本地规则。";
  }
  return "本次使用本地规则。";
}

function getPendingCount(summary = {}) {
  return Number(summary.pending ?? Number(summary.skipped || 0) + Number(summary.failed || 0));
}

function formatUnmatchedNote(summary = {}) {
  const count = Number(summary.unmatched || 0);
  if (!count) {
    return "";
  }
  const labels = (Array.isArray(summary.unmatchedBlocks) ? summary.unmatchedBlocks : [])
    .filter(Boolean)
    .slice(0, 3)
    .join("、");
  return `${count} 个重复块无匹配资料条目${labels ? `（${labels}）` : ""}。`;
}

function formatElapsedTime(startedAt) {
  const start = Number(startedAt || 0);
  if (!start) {
    return "";
  }
  const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000));
  if (seconds < 1) {
    return "";
  }
  if (seconds < 60) {
    return `${seconds} 秒`;
  }
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes} 分 ${rest} 秒` : `${minutes} 分钟`;
}

function setStatus(message, isError = false) {
  els.status.textContent = message;
  els.status.classList.toggle("error", isError);
}

async function sendToActiveTab(message) {
  const [tab] = await queryTabs({ active: true, currentWindow: true });
  if (!tab?.id) {
    throw new Error("No active tab found.");
  }

  await executeScript(tab.id, "src/content.js");

  try {
    return await sendTabMessage(tab.id, message);
  } catch (firstError) {
    try {
      await executeScript(tab.id, "src/content.js");
      return await sendTabMessage(tab.id, message);
    } catch {
      throw firstError;
    }
  }
}

function queryTabs(query) {
  return new Promise((resolve) => {
    chrome.tabs.query(query, resolve);
  });
}

function executeScript(tabId, file) {
  return new Promise((resolve, reject) => {
    chrome.scripting.executeScript({ target: { tabId }, files: [file] }, () => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
      } else {
        resolve();
      }
    });
  });
}

function sendTabMessage(tabId, message) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }
      if (!response?.ok) {
        reject(new Error(response?.error || "Tab message failed."));
        return;
      }
      resolve(response);
    });
  });
}

function sendRuntimeMessage(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }
      if (!response?.ok) {
        reject(new Error(response?.error || "Runtime message failed."));
        return;
      }
      resolve(response.data);
    });
  });
}
