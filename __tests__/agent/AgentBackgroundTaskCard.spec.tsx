import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nProvider } from "@/i18n";
import { AgentBackgroundTaskCard } from "@/components/agent/AgentBackgroundTaskCard";
import {
  cancelAgentBackgroundTask,
  getAgentBackgroundTask,
  retryAgentBackgroundTask,
} from "@/actions/agentBackgroundTask.actions";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

vi.mock("@/components/agent/AgentChatProvider", () => ({
  useAgentChat: () => ({ sendMessage: vi.fn(), transferToRole: vi.fn(), activeRole: "pilot" }),
}));

vi.mock("@/actions/agentBackgroundTask.actions", () => ({
  getAgentBackgroundTask: vi.fn(),
  cancelAgentBackgroundTask: vi.fn(),
  retryAgentBackgroundTask: vi.fn(),
}));

const getTask = vi.mocked(getAgentBackgroundTask);
const cancelTask = vi.mocked(cancelAgentBackgroundTask);
const retryTask = vi.mocked(retryAgentBackgroundTask);

function matchReceipt(taskStatus: "QUEUED" | "RUNNING" = "QUEUED") {
  return {
    status: "backgrounded" as const,
    taskId: "task-1",
    kind: "AGENT_MATCH_JOB" as const,
    taskStatus,
    jobId: "job-1",
    jobTitle: "Backend Engineer",
    company: "Acme",
    sourceLabel: "career-profile",
  };
}

function dto(overrides: Record<string, unknown> = {}) {
  return {
    id: "task-1",
    kind: "AGENT_MATCH_JOB",
    status: "RUNNING",
    currentStep: "RUN_ANALYSIS",
    failureCode: null,
    failureDetail: null,
    cancelRequested: false,
    createdAt: "2026-12-04T00:00:00.000Z",
    startedAt: "2026-12-04T00:00:01.000Z",
    completedAt: null,
    target: { jobId: "job-1", jobTitle: "Backend Engineer", company: "Acme" },
    result: null,
    ...overrides,
  };
}

function renderCard(receipt = matchReceipt()) {
  return render(
    <I18nProvider>
      <AgentBackgroundTaskCard receipt={receipt} />
    </I18nProvider>,
  );
}

describe("AgentBackgroundTaskCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it("cancels an active background task and updates to cancelled state", async () => {
    getTask
      .mockResolvedValueOnce({ success: true, data: { task: dto({ status: "RUNNING" }) as never } })
      .mockResolvedValueOnce({
        success: true,
        data: { task: dto({ status: "CANCELLED", currentStep: null }) as never },
      });
    cancelTask.mockResolvedValue({ success: true, data: { status: "CANCELLED" } });

    renderCard();
    const cancelBtn = await screen.findByTestId("agent-background-task-cancel");
    await userEvent.click(cancelBtn);

    expect(cancelTask).toHaveBeenCalledWith({ taskId: "task-1" });
    expect(await screen.findByTestId("agent-background-task-status")).toHaveTextContent("已取消");
  });

  it("expands succeeded match results on click", async () => {
    getTask.mockResolvedValue({
      success: true,
      data: {
        task: dto({
          status: "SUCCEEDED",
          currentStep: null,
          result: {
            status: "ok",
            analysisId: "analysis-1",
            jobId: "job-1",
            jobTitle: "Backend Engineer",
            company: "Acme",
            source: { kind: "career-profile" },
            verdict: "PASS",
            reasons: "Strong backend alignment",
            hardRequirements: null,
            coreMatch: null,
            preferenceMatch: null,
            provider: "DEEPSEEK",
            model: "deepseek-chat",
            completedAt: "2026-12-04T00:00:05.000Z",
            saved: true,
          },
        }) as never,
      },
    });

    renderCard();
    expect(await screen.findByTestId("agent-background-task-status")).toHaveTextContent("已完成");
    await userEvent.click(screen.getByRole("button", { name: "查看结果" }));
    expect(await screen.findByTestId("agent-background-task-result")).toHaveTextContent(
      "Strong backend alignment",
    );
  });

  it("shows failure details and invokes retry on FAILED tasks", async () => {
    getTask.mockResolvedValue({
      success: true,
      data: {
        task: dto({
          status: "FAILED",
          currentStep: null,
          failureCode: "AI_TIMEOUT",
          failureDetail: "Model timed out",
        }) as never,
      },
    });
    retryTask.mockResolvedValue({
      success: true,
      data: { task: dto({ status: "QUEUED", currentStep: null }) as never },
    });

    renderCard();
    expect(await screen.findByTestId("agent-background-task-failure")).toHaveTextContent("Model timed out");
    await userEvent.click(screen.getByTestId("agent-background-task-retry"));
    expect(retryTask).toHaveBeenCalledWith({ taskId: "task-1" });
  });

  it("stops polling and renders a visible error on TASK_NOT_FOUND", async () => {
    vi.useFakeTimers();
    getTask.mockResolvedValue({
      success: false,
      message: "Task not found",
      code: "TASK_NOT_FOUND",
    });

    renderCard();
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId("agent-background-task-load-error")).toHaveTextContent("Task not found");
    const callsAfterInitial = getTask.mock.calls.length;

    await act(async () => {
      vi.advanceTimersByTime(6000);
      await Promise.resolve();
    });
    expect(getTask.mock.calls.length).toBe(callsAfterInitial);
  });
});
