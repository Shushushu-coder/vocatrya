"use client";
import {
  Company,
  JobLocation,
  JobResponse,
  JobSource,
  JobStatus,
  JobTitle,
  Tag,
} from "@/models/job.model";
import { TipTapContentViewer } from "../TipTapContentViewer";
import { jobDescriptionEditorHtml } from "@/lib/jobs/description";
import { Badge } from "../ui/badge";
import { Card } from "../ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { Sparkles } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useTabQueryParam } from "@/hooks/useTabQueryParam";
import { useAgentChat } from "@/components/agent/AgentChatProvider";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { NotesSection } from "./NotesSection";
import { useState, useMemo, useEffect } from "react";
import { MatchDetails } from "../automations/MatchDetails";
import type { JobMatchData } from "@/models/ai.schemas";
import { DeleteAlertDialog } from "../DeleteAlertDialog";
import { AddJob } from "./AddJob";
import { deleteJobById, getJobDetails, updateJobStatus } from "@/actions/job.actions";
import { toastError, toastSuccess } from "@/lib/toast";
import { JobDetailsHeader } from "./job-details/JobDetailsHeader";
import { JobSummaryCard } from "./job-details/JobSummaryCard";
import { JobTabEmptyState } from "./job-details/JobTabEmptyState";
import { CoverLetterTab } from "./job-details/CoverLetterTab";
import { useAutoMatch } from "./job-details/useAutoMatch";
import { JobContactsTab } from "./job-details/JobContactsTab";
import { ApplicationTimelineTab } from "./job-details/ApplicationTimelineTab";
import { ApplicationResumeBindingPanel } from "./job-details/ApplicationResumeBindingPanel";
import { MatchAnalysisPanel } from "./job-details/MatchAnalysisPanel";
import { InterviewPrepSection } from "./job-details/InterviewPrepSection";
import type { AbRolloutScope } from "@/lib/career/capabilities";
import { isAbJobReadMode } from "@/lib/career/jobsReadCapabilities";
import {
  isFullAbCapabilityEnabled,
  isRestrictedResumeBindingSurfaceEnabled,
} from "@/lib/career/capabilities";
import { useCareerSurfaces } from "@/context/CareerSurfacesContext";
import { useI18n } from "@/i18n";
import { JobTaskButton } from "./job-details/JobTaskButton";

const LEGACY_JOB_DETAIL_TABS = [
  "description",
  "match",
  "prep",
  "letter",
  "notes",
  "contacts",
] as const;

const AB_JOB_DETAIL_TABS = [
  "description",
  "timeline",
  "match",
  "prep",
  "letter",
  "notes",
  "contacts",
] as const;

// Cover letter and contacts have no canonical fresh-native implementation
// yet — under fresh + full those tabs are simply absent, so a retained
// ?tab=letter link falls back to the description tab.
const FRESH_FULL_JOB_DETAIL_TABS = [
  "description",
  "timeline",
  "match",
  "prep",
  "notes",
] as const;

type JobDetailsProps = {
  job: JobResponse;
  jobStatuses: JobStatus[];
  companies: Company[];
  titles: JobTitle[];
  locations: JobLocation[];
  sources: JobSource[];
  tags: Tag[];
  careerRuntimeMode?: string;
  abRolloutScope?: AbRolloutScope;
  /** Account zone for deadline display/overdue semantics. */
  timeZone?: string;
};

function JobDetails({
  job,
  jobStatuses,
  companies,
  titles,
  locations,
  sources,
  tags,
  careerRuntimeMode,
  abRolloutScope,
  timeZone,
}: JobDetailsProps) {
  const { t } = useI18n();
  const showTimeline = isAbJobReadMode(careerRuntimeMode, abRolloutScope);
  const showRestrictedResumePanel = isRestrictedResumeBindingSurfaceEnabled(
    careerRuntimeMode ?? "",
    abRolloutScope ?? "none",
  );
  const canMutateTimeline = isFullAbCapabilityEnabled(
    careerRuntimeMode ?? "",
    abRolloutScope ?? "none",
  );
  const { freshNativeFull, jobMutationsEnabled } = useCareerSurfaces();
  // Archived canonical job: the whole page is read-only (D1) — historical
  // facts stay visible, every mutation affordance is removed, and restore
  // lives in Settings → Archived Data.
  const isArchived = job.abCompat?.uiStatus === "archived";
  // The prep-goal surface follows the same full-AB capability contract the
  // server enforces (assertPrepSurfaceEnabled). Under legacy/partial modes
  // the tab is removed entirely — a direct ?tab=prep link then falls back
  // to the default tab instead of dead-loading a denied surface.
  const prepSurfaceEnabled = isFullAbCapabilityEnabled(
    careerRuntimeMode ?? "",
    abRolloutScope ?? "none",
  );
  const baseTabs = freshNativeFull
    ? FRESH_FULL_JOB_DETAIL_TABS
    : showTimeline
      ? AB_JOB_DETAIL_TABS
      : LEGACY_JOB_DETAIL_TABS;
  const jobDetailTabs = prepSurfaceEnabled
    ? baseTabs
    : baseTabs.filter((tab) => tab !== "prep");
  const {
    open: openChat,
    startNewConversation,
    sendMessage,
    approvalPending,
    busy: chatBusy,
  } = useAgentChat();
  const [showClearChatConfirm, setShowClearChatConfirm] = useState(false);
  const [pendingChatMessage, setPendingChatMessage] = useState("");
  const [currentStatus, setCurrentStatus] = useState(job.Status);
  useEffect(() => {
    setCurrentStatus(job.Status);
  }, [job.Status]);
  const [editJobTarget, setEditJobTarget] = useState<JobResponse | null>(
    null,
  );
  const [deleteAlertOpen, setDeleteAlertOpen] = useState(false);
  const [noteOpenTrigger, setNoteOpenTrigger] = useState(0);
  const [notesCount, setNotesCount] = useState(0);
  const [timelineRefreshKey, setTimelineRefreshKey] = useState(0);
  const router = useRouter();
  const searchParams = useSearchParams();
  const reflectionStepDeepLinkId = searchParams.get("reflectionStepId");
  const [activeTab, handleTabChange] = useTabQueryParam(
    jobDetailTabs,
    "description",
  );
  const goBack = () => router.back();

  // Derived from the server prop, not local state: the chat saves the match
  // server-side and fires router.refresh(), so mirrored state would go stale.
  const parsedMatchData = useMemo(() => {
    if (!job.matchData) return null;
    try {
      return JSON.parse(job.matchData) as JobMatchData;
    } catch {
      return null;
    }
  }, [job.matchData]);

  const jobLabel = `${job.JobTitle?.label ?? "this job"}${
    job.Company?.label ? ` at ${job.Company.label}` : ""
  }`;

  // Panel first so a failed clear can never leave a button looking dead, and
  // the message is sent either way — a conversation that would not clear is no
  // reason to withhold it.
  const startChat = async (text: string) => {
    openChat();
    try {
      await startNewConversation();
    } catch {
      // The message still goes out if the draft could not be prepared.
    }
    void sendMessage({ parts: [{ type: "text", text }] });
  };

  const requestChat = (text: string) => {
    if (approvalPending) {
      setPendingChatMessage(text);
      setShowClearChatConfirm(true);
      return;
    }
    void startChat(text);
  };

  const onMatch = () => requestChat(`Match my resume to ${jobLabel}`);
  const onCoverLetter = () =>
    requestChat(`Write a cover letter for ${jobLabel}`);

  useAutoMatch(onMatch, !freshNativeFull && jobMutationsEnabled && !isArchived);

  // Doubles as the busy gate: the header button, the empty state and
  // Regenerate all key on this one reason.
  const coverLetterBlockedReason =
    isArchived
      ? t("settings.archiveReadOnlyNotice")
      : !jobMutationsEnabled
      ? t("career.jobsReadOnlyTitle")
      : job.descriptionCompleteness === "title-only"
        ? t("jobs.addDescriptionFirst")
        : chatBusy
          ? t("jobs.assistantBusy")
          : undefined;

  const onEditJob = () => {
    setEditJobTarget({ ...job, Status: currentStatus });
  };

  const resetEditJob = () => setEditJobTarget(null);

  const onAddNote = () => {
    handleTabChange("notes");
    setNoteOpenTrigger((prev) => prev + 1);
  };

  const onChangeStatus = async (status: JobStatus) => {
    const { success, message } = await updateJobStatus(job.id, status);
    if (!success) {
      toastError(message);
      return;
    }
    const refreshed = await getJobDetails(job.id);
    router.refresh();
    setTimelineRefreshKey((prev) => prev + 1);
    if (refreshed?.success && refreshed.job) {
      setCurrentStatus(refreshed.job.Status);
      if (refreshed.job.Status.value !== status.value) {
        toastError(t("jobs.statusUnchanged"));
        return;
      }
    } else {
      setCurrentStatus(status);
    }
    toastSuccess(t("jobs.updatedSuccess"));
  };

  const onDeleteJob = async () => {
    const { success, message } = await deleteJobById(job.id);
    if (success) {
      toastSuccess(
        showTimeline ? t("jobs.archivedSuccess") : t("jobs.deletedSuccess"),
      );
      router.push("/dashboard/myjobs");
    } else {
      toastError(message);
    }
  };

  return (
    <>
      <div className="py-6 space-y-6">
        {isArchived && (
          <Card
            className="flex items-center justify-between gap-3 p-4"
            data-testid="job-archived-banner"
          >
            <p className="text-sm text-muted-foreground">
              {t("settings.archiveJobReadOnlyNotice")}
            </p>
          </Card>
        )}
        <JobDetailsHeader
          job={job}
          jobStatuses={jobStatuses}
          currentStatus={currentStatus}
          coverLetterBlockedReason={coverLetterBlockedReason}
          chatBusy={chatBusy}
          showAiActions={!freshNativeFull}
          archived={isArchived}
          onBack={goBack}
          onMatch={onMatch}
          onCoverLetter={onCoverLetter}
          onEdit={onEditJob}
          onDelete={() => setDeleteAlertOpen(true)}
          onAddNote={onAddNote}
          onChangeStatus={onChangeStatus}
          taskAction={
            prepSurfaceEnabled && !isArchived ? (
              <JobTaskButton jobOpportunityId={job.id} />
            ) : undefined
          }
        />

        <JobSummaryCard
          job={job}
          currentStatus={currentStatus}
          matchData={parsedMatchData}
          showCampusFields={showTimeline}
          showMatchScore={!freshNativeFull}
          timeZone={timeZone}
        />

        {showRestrictedResumePanel && !isArchived && (
          <Card
            className="p-6"
            data-testid="restricted-submitted-resume-panel"
          >
            <ApplicationResumeBindingPanel
              jobId={job.id}
              refreshKey={timelineRefreshKey}
            />
          </Card>
        )}

        <Tabs value={activeTab} onValueChange={handleTabChange}>
          <TabsList>
            <TabsTrigger value="description">{t("common.description")}</TabsTrigger>
            {showTimeline && (
              <TabsTrigger value="timeline">{t("jobs.timelineTab")}</TabsTrigger>
            )}
            {freshNativeFull ? (
              <TabsTrigger value="match">{t("jobs.matchTab")}</TabsTrigger>
            ) : (
              <TabsTrigger value="match">{t("automations.aiMatch")}</TabsTrigger>
            )}
            {prepSurfaceEnabled && (
              <TabsTrigger value="prep">{t("interviewPrep.tab")}</TabsTrigger>
            )}
            {!freshNativeFull && (
              <TabsTrigger value="letter">{t("jobs.coverLetter")}</TabsTrigger>
            )}
            <TabsTrigger value="notes">
              {t("common.notes")}
              {notesCount > 0 && (
                <Badge variant="secondary" className="ml-2">
                  {notesCount}
                </Badge>
              )}
            </TabsTrigger>
            {!freshNativeFull && (
              <TabsTrigger value="contacts">
                {t("jobs.contactsTab")}
                {(job.contactLinks?.length ?? 0) > 0 && (
                  <Badge variant="secondary" className="ml-2">
                    {job.contactLinks!.length}
                  </Badge>
                )}
              </TabsTrigger>
            )}
          </TabsList>
          <TabsContent value="description" className="mt-4">
            <Card className="p-6">
              <TipTapContentViewer content={jobDescriptionEditorHtml(job)} />
            </Card>
          </TabsContent>
          {showTimeline && (
            <TabsContent value="timeline" className="mt-4">
              <Card className="p-6">
                <ApplicationTimelineTab
                  jobId={job.id}
                  refreshKey={timelineRefreshKey}
                  canMutate={canMutateTimeline && !isArchived}
                  companyName={job.Company?.label}
                  roleTitle={job.JobTitle?.label}
                  initialReflectionStepId={reflectionStepDeepLinkId}
                />
              </Card>
            </TabsContent>
          )}
          <TabsContent value="match" className="mt-4">
            <Card className="p-6">
              {freshNativeFull ? (
                <MatchAnalysisPanel jobId={job.id} />
              ) : parsedMatchData && parsedMatchData.analyzed !== false ? (
                <MatchDetails matchData={parsedMatchData} />
              ) : (
                <JobTabEmptyState
                  icon={Sparkles}
                  title={t("jobs.noMatchYet")}
                  description={t("jobs.noMatchDescription")}
                  actionLabel={t("jobs.matchWithAi")}
                  onAction={onMatch}
                  actionDisabled={isArchived || chatBusy || !jobMutationsEnabled}
                  actionTitle={chatBusy ? t("jobs.assistantBusy") : undefined}
                />
              )}
            </Card>
          </TabsContent>
          {prepSurfaceEnabled && (
            <TabsContent value="prep" className="mt-4">
              <Card className="p-6">
                <InterviewPrepSection jobId={job.id} />
              </Card>
            </TabsContent>
          )}
          {!freshNativeFull && (
            <TabsContent value="letter" className="mt-4">
              <Card className="p-6">
                <CoverLetterTab
                  letter={job.CoverLetter}
                  blockedReason={coverLetterBlockedReason}
                  onGenerate={onCoverLetter}
                />
              </Card>
            </TabsContent>
          )}
          {/* forceMount keeps ⋮ → Add a Note and the count badge working off-tab. */}
          <TabsContent
            value="notes"
            className="mt-4 data-[state=inactive]:hidden"
            forceMount
          >
            <Card className="p-6">
              <NotesSection
                jobId={job.id}
                openTrigger={noteOpenTrigger}
                onCountChange={setNotesCount}
                readOnly={isArchived}
              />
            </Card>
          </TabsContent>
          {!freshNativeFull && (
            <TabsContent value="contacts" className="mt-4">
              <Card className="p-6">
                <JobContactsTab
                  jobId={job.id}
                  links={job.contactLinks ?? []}
                  companies={companies}
                  locations={locations}
                />
              </Card>
            </TabsContent>
          )}
        </Tabs>
      </div>
      <AddJob
        jobStatuses={jobStatuses}
        companies={companies}
        jobTitles={titles}
        locations={locations}
        jobSources={sources}
        tags={tags}
        editJob={editJobTarget}
        resetEditJob={resetEditJob}
        hideTrigger
        careerRuntimeMode={careerRuntimeMode}
        abRolloutScope={abRolloutScope}
        timeZone={timeZone}
        onSaved={() => {
          resetEditJob();
          setTimelineRefreshKey((prev) => prev + 1);
          router.refresh();
        }}
      />
      <DeleteAlertDialog
        pageTitle="job"
        alertTitle={
          showTimeline ? t("jobs.archiveConfirm") : t("jobs.deleteConfirm")
        }
        alertDescription={
          showTimeline ? t("jobs.archiveConfirmDescription") : undefined
        }
        actionLabel={showTimeline ? t("jobs.archiveAction") : undefined}
        open={deleteAlertOpen}
        onOpenChange={setDeleteAlertOpen}
        onDelete={onDeleteJob}
      />
      {/* CLEAR CHAT BEFORE AN AI ACTION CONFIRM */}
      <AlertDialog
        open={showClearChatConfirm}
        onOpenChange={setShowClearChatConfirm}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("jobs.clearChatTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("jobs.clearChatDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void startChat(pendingChatMessage)}>
              {t("jobs.clearAndContinue")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

export default JobDetails;
