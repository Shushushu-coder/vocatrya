import { SCRIPT_VERSION } from "./kernel/constants.js";
import { applyAutofillPlan, buildExpandedBlockCandidates, expandMissingRepeatBlocks, fillElementSmart, findAddBlockButton, formatUnmatchedBlocksNote, getMaxRepeatGroupIndexForCategory, runOneClickAutofill, undoAutofill } from "./kernel/fill.js";
import { createAutofillJournal, getAutofillJournal, getLatestAutofillJournal, recordJournalResult, snapshotJournalEntry, undoAutofillJournal } from "./kernel/journal.js";
import { buildAutofillPreview, confirmAutofillPreview, getPendingAutofillPreview, runAutofillPreview } from "./kernel/preview.js";
import { detectFrameworkWriter, getOrderedFrameworkWriters, WRITERS } from "./kernel/writers/index.js";
import { findVisibleChoiceOptions, getOptions, isSingleFieldChoiceScope, resolveChoicePopupRoots } from "./kernel/labels.js";
import { buildCandidateLabels, createAiAutofillCandidate, createAutofillCandidate, getContextualSemanticBucket, getEntryOccurrenceIndex, getEntrySemanticBucket, getFieldMatchLabel, getFieldSemanticBucket, getOccurrenceMatchBonus, guessAutofillValueFieldType, inferFieldLabel, inferMatchSection, isCategoryCompatibleForMapping, isRepeatGroupOccurrenceMismatch, isSemanticallyIncompatible, resolveEntryValueForField, scoreAutofillCandidate } from "./kernel/match.js";
import { buildAutofillPlan, collectUnmatchedRepeatBlocks } from "./kernel/plan.js";
import { buildProfileEntries, getEntryItemGroupKey, normalizeProfileCategory, profileV2ToProfileSections } from "./kernel/profileModel.js";
import { findAddedBlockRoot, findRepeatItemInstanceRoot, getFieldRepeatGroupId, getOrCreateRepeatGroupId, getRepeatItemSignature, signaturesLikelySameItem } from "./kernel/repeatGroups.js";
import { getControlCurrentValue, getDateRangeEndIndex, getFrameworkHiddenControlHost } from "./kernel/scan.js";
import { compactText, normalizeMatchKey, normalizeText } from "./kernel/utils.js";
import { fillAntdSelect, fillFrameworkDateField } from "./kernel/writers/antd.js";
import { datesDisplayEquivalent, formatDatePartsForPicker, getFieldValidationError, parseProfileDateParts } from "./kernel/writers/common.js";
import { appState, getAutofillDebugSnapshot, getAutofillRuntimeState } from "./state.js";
import { renderFloatingStatus } from "./ui/floatingStatus.js";
import { clearMarks } from "./ui/marks.js";
import { renderProfilePanel, restoreProfilePanelState, showProfilePanel } from "./ui/profilePanel.js";


  if (window.__OJAF_AUTOFILL_VERSION__ !== SCRIPT_VERSION) {


  window.__OJAF_AUTOFILL_VERSION__ = SCRIPT_VERSION;

  window.__OJAF_AUTOFILL_LOADED__ = true;

  appState.renderHooks.floating = renderFloatingStatus;
  appState.renderHooks.panel = renderProfilePanel;


  async function handleContentMessage(message) {
    if (message.type === "OJAF_SHOW_PROFILE_PANEL") {
      showProfilePanel();
      renderProfilePanel();
      return { visible: true };
    }

    if (message.type === "OJAF_START_AUTOFILL") {
      return runOneClickAutofill();
    }

    if (message.type === "OJAF_PREVIEW_AUTOFILL") {
      return runAutofillPreview();
    }

    if (message.type === "OJAF_CONFIRM_AUTOFILL") {
      return confirmAutofillPreview({
        selectedCandidateIds: message.selectedCandidateIds || message.candidateIds
      });
    }

    if (message.type === "OJAF_UNDO_AUTOFILL") {
      return undoAutofill({ runId: message.runId, fieldIds: message.fieldIds });
    }

    if (message.type === "OJAF_GET_RUNTIME_STATE") {
      return getAutofillRuntimeState();
    }

    if (message.type === "OJAF_GET_DEBUG_SNAPSHOT") {
      return getAutofillDebugSnapshot();
    }

    if (message.type === "OJAF_CLEAR_MARKS") {
      clearMarks();
      return {};
    }

    return undefined;
  }


  const messageHandler = (message, _sender, sendResponse) => {
    if (!message || typeof message.type !== "string" || !message.type.startsWith("OJAF_")) {
      return undefined;
    }

    handleContentMessage(message)
      .then((data) => {
        if (data === undefined) {
          sendResponse({ ok: false, error: `Unknown message type: ${message.type}` });
          return;
        }
        sendResponse({ ok: true, data });
      })
      .catch((error) => {
        sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) });
      });

    return true;
  };


  if (chrome?.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local" || !changes.profileV2) {
        return;
      }

      appState.currentProfileV2 = changes.profileV2.newValue || null;
      if (appState.profilePanelVisible) {
        renderProfilePanel();
      }
    });
  }


  void restoreProfilePanelState();


  window.__OJAF_AUTOFILL_INTERNALS__ = {
    normalizeText,
    compactText,
    normalizeMatchKey,
    normalizeProfileCategory,
    getFieldMatchLabel,
    inferFieldLabel,
    inferMatchSection,
    buildCandidateLabels,
    profileV2ToProfileSections,
    buildProfileEntries,
    getEntryItemGroupKey,
    getEntryOccurrenceIndex,
    isRepeatGroupOccurrenceMismatch,
    getOccurrenceMatchBonus,
    isCategoryCompatibleForMapping,
    scoreAutofillCandidate,
    createAutofillCandidate,
    createAiAutofillCandidate,
    buildAutofillPlan,
    buildExpandedBlockCandidates,
    findAddedBlockRoot,
    collectUnmatchedRepeatBlocks,
    formatUnmatchedBlocksNote,
    getOrCreateRepeatGroupId,
    getFieldRepeatGroupId,
    findRepeatItemInstanceRoot,
    getRepeatItemSignature,
    signaturesLikelySameItem,
    guessAutofillValueFieldType,
    resolveEntryValueForField,
    getFieldSemanticBucket,
    getEntrySemanticBucket,
    getContextualSemanticBucket,
    isSemanticallyIncompatible,
    getDateRangeEndIndex,
    getFrameworkHiddenControlHost,
    getOptions,
    resolveChoicePopupRoots,
    findVisibleChoiceOptions,
    isSingleFieldChoiceScope,
    getControlCurrentValue,
    parseProfileDateParts,
    formatDatePartsForPicker,
    datesDisplayEquivalent,
    getFieldValidationError,
    fillElementSmart,
    fillAntdSelect,
    fillFrameworkDateField,
    applyAutofillPlan,
    findAddBlockButton,
    expandMissingRepeatBlocks,
    getMaxRepeatGroupIndexForCategory,
    detectFrameworkWriter,
    getOrderedFrameworkWriters,
    WRITERS,
    runAutofillPreview,
    confirmAutofillPreview,
    getPendingAutofillPreview,
    buildAutofillPreview,
    undoAutofill,
    createAutofillJournal,
    getAutofillJournal,
    getLatestAutofillJournal,
    snapshotJournalEntry,
    recordJournalResult,
    undoAutofillJournal
  };


  if (window.__OJAF_AUTOFILL_MESSAGE_HANDLER__) {
    chrome.runtime.onMessage.removeListener(window.__OJAF_AUTOFILL_MESSAGE_HANDLER__);
  }

  window.__OJAF_AUTOFILL_MESSAGE_HANDLER__ = messageHandler;

  chrome.runtime.onMessage.addListener(messageHandler);
}
