"use server";

import prisma from "@/lib/db";
import { CareerRuntimeError } from "@/lib/career/errors";
import {
  getHarnessTask,
  requestTaskCancel,
  requestTaskRetry,
} from "@/lib/harness/taskService";
import { toAgentBackgroundTaskDTO } from "@/lib/harness/agentAnalysis";
import { kickHarnessRunner } from "@/lib/harness/runner";
import { HARNESS_TASK_KIND } from "@/lib/harness/types";
import { handleError } from "@/lib/utils";
import type { ActionResult } from "@/models/action.model";
import type { AgentBackgroundTaskDTO } from "@/models/agent.model";
import { requireUser } from "./shared";

function actionError(error: unknown, msg: string): ActionResult<never> {
  if (error instanceof CareerRuntimeError) {
    return { success: false, message: error.message, code: error.code };
  }
  return handleError(error, msg) as ActionResult<never>;
}

function assertAnalysisKind(kind: string) {
  if (
    kind !== HARNESS_TASK_KIND.AGENT_MATCH_JOB &&
    kind !== HARNESS_TASK_KIND.AGENT_REVIEW_RESUME
  ) {
    throw new CareerRuntimeError("TASK_NOT_FOUND", "Task not found");
  }
}

async function loadOwned(taskId: string) {
  const user = await requireUser();
  const task = await getHarnessTask(prisma, user.id, taskId);
  assertAnalysisKind(task.kind);
  return task;
}

export async function getAgentBackgroundTask(input: {
  taskId: string;
}): Promise<ActionResult<{ task: AgentBackgroundTaskDTO }>> {
  try {
    const task = await loadOwned(input?.taskId ?? "");
    return {
      success: true,
      data: { task: await toAgentBackgroundTaskDTO(prisma, task) },
    };
  } catch (error) {
    return actionError(error, "Failed to load background task");
  }
}

export async function cancelAgentBackgroundTask(input: {
  taskId: string;
}): Promise<ActionResult<{ status: string }>> {
  try {
    const user = await requireUser();
    const existing = await getHarnessTask(prisma, user.id, input?.taskId ?? "");
    assertAnalysisKind(existing.kind);
    const data = await requestTaskCancel(prisma, user.id, existing.id);
    return { success: true, data };
  } catch (error) {
    return actionError(error, "Failed to cancel background task");
  }
}

export async function retryAgentBackgroundTask(input: {
  taskId: string;
}): Promise<ActionResult<{ task: AgentBackgroundTaskDTO }>> {
  try {
    const user = await requireUser();
    const existing = await getHarnessTask(prisma, user.id, input?.taskId ?? "");
    assertAnalysisKind(existing.kind);
    const task = await requestTaskRetry(prisma, user.id, existing.id);
    kickHarnessRunner();
    return {
      success: true,
      data: { task: await toAgentBackgroundTaskDTO(prisma, task) },
    };
  } catch (error) {
    return actionError(error, "Failed to retry background task");
  }
}
