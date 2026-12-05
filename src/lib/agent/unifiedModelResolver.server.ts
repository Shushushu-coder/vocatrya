import "server-only";
import type { PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { resolveBusinessAIConfig, type BusinessAISource } from "@/lib/ai/assignments";
import {
  agentRoleAssignmentPurpose,
  AI_BUSINESS_ERROR_CODES,
  AIBusinessError,
  classifyAIConnection,
} from "@/lib/ai/connections";
import { checkStreamingTurnReadiness } from "@/lib/ai/streaming-execution";
import { bindManagedBusinessLock, isManagedResolution } from "@/lib/ai/business-execution-lock";
import { decodeManagedAiProvenance, type ManagedAiProvenanceV1 } from "@/lib/ai/managed-provenance";
import {
  getCachedManagedBinding,
  setCachedManagedBinding,
} from "@/lib/ai/managed-preflight-cache";
import type { AgentRole } from "./agentRoles";
import { APP_PATH, NATIVE_PATH, nativeReadinessReport } from "./nativeSession.server";
import type { PlannedRouteStep } from "./unifiedRouter";

export type UnifiedConfigSource =
  | "explicit"
  | "default"
  | "legacy_dialogue";

export type ResolvedUnifiedRouterTarget = {
  connectionId: string;
  model: string;
  provider: string;
  backendKind: string;
  configSource: UnifiedConfigSource;
  connectionClass: "MANAGED" | "BYOK" | "ACCOUNT_LOGIN";
  managedAiProvenance?: ManagedAiProvenanceV1;
};

export type ResolvedUnifiedStepTarget = {
  role: AgentRole;
  objective: string;
  connectionId: string;
  model: string;
  provider: string;
  backendKind: string;
  executionPath: typeof APP_PATH | typeof NATIVE_PATH;
  configSource: UnifiedConfigSource;
  connectionClass: "MANAGED" | "BYOK" | "ACCOUNT_LOGIN";
  managedAiProvenance?: ManagedAiProvenanceV1;
};

function mapConfigSource(resolution: {
  source: BusinessAISource;
  legacyFallbackPurpose?: "CAREER_DIALOGUE";
}): UnifiedConfigSource {
  if (resolution.legacyFallbackPurpose === "CAREER_DIALOGUE") {
    return "legacy_dialogue";
  }
  if (resolution.source === "BUSINESS_ASSIGNMENT") return "explicit";
  return "default";
}

/**
 * Checks whether the user has ANY unified/new-era assignment configured
 * (GLOBAL_DEFAULT, AGENT_*, or CAREER_DIALOGUE). Used to distinguish
 * unified-ready users from legacy null-lock `settings.ai` fixtures.
 */
export async function userHasUnifiedModelConfig(
  userId: string,
  db: PrismaClient = prisma,
): Promise<boolean> {
  const count = await db.aIBusinessAssignment.count({
    where: {
      userId,
      purpose: {
        in: [
          "GLOBAL_DEFAULT",
          "AGENT_ROUTER",
          "AGENT_PILOT",
          "AGENT_INSIGHT",
          "AGENT_REFLECT",
          "CAREER_DIALOGUE",
        ],
      },
    },
  });
  return count > 0;
}

/**
 * Resolves the Layer 1 router model (D01/D07/D08-Q3):
 * AGENT_ROUTER -> GLOBAL_DEFAULT -> read-only legacy CAREER_DIALOGUE.
 * Explicit broken AGENT_ROUTER fails closed (never silently falls back).
 */
export async function resolveUnifiedRouterConfig(
  userId: string,
  db: PrismaClient = prisma,
): Promise<ResolvedUnifiedRouterTarget> {
  const resolution = await resolveBusinessAIConfig(
    { userId, purpose: "AGENT_ROUTER" },
    db,
  );
  if (resolution.status === "INVALID_ASSIGNMENT") {
    throw new AIBusinessError(
      resolution.code,
      `Smart Router configuration is unavailable (${resolution.code}). Check Model Configuration in Settings.`,
    );
  }
  if (resolution.status !== "RESOLVED") {
    throw new AIBusinessError(
      AI_BUSINESS_ERROR_CODES.ASSIGNED_CONNECTION_UNAVAILABLE,
      "No Default Model or Smart Router model is configured. Configure one in Settings > Model Configuration.",
    );
  }
  const connection = await db.aIConnection.findFirst({
    where: { id: resolution.connectionId, userId, archivedAt: null },
    select: {
      id: true,
      provider: true,
      backendKind: true,
      authType: true,
      credentialRef: true,
      runtimeProfileRef: true,
      accountIdentity: true,
      status: true,
      archivedAt: true,
    },
  });
  if (!connection) {
    throw new AIBusinessError(
      AI_BUSINESS_ERROR_CODES.ASSIGNED_CONNECTION_UNAVAILABLE,
      "Smart Router connection is unavailable.",
    );
  }
  const cls = classifyAIConnection(connection);
  if (cls === "INVALID") {
    throw new AIBusinessError(
      AI_BUSINESS_ERROR_CODES.UNSUPPORTED_PROVIDER_RUNTIME_COMBINATION,
      "Smart Router connection has an invalid identity.",
    );
  }
  let managedAiProvenance: ManagedAiProvenanceV1 | undefined;
  if (isManagedResolution(resolution)) {
    const bindInput = {
      userId,
      connectionId: resolution.connectionId,
      model: resolution.model,
      business: "CAREER_DIALOGUE",
      resourceKey: `router:${userId}`,
    };
    const cached = getCachedManagedBinding(bindInput);
    if (cached) {
      managedAiProvenance = cached;
    } else {
      const lock = await bindManagedBusinessLock(bindInput);
      managedAiProvenance =
        decodeManagedAiProvenance(lock.managedAiProvenance) ?? undefined;
      if (managedAiProvenance) {
        setCachedManagedBinding(bindInput, managedAiProvenance);
      }
    }
  }
  return {
    connectionId: resolution.connectionId,
    model: resolution.model,
    provider: resolution.provider,
    backendKind: resolution.backendKind,
    configSource: mapConfigSource(resolution),
    connectionClass: cls,
    managedAiProvenance,
  };
}

/**
 * Resolves and pre-validates one role step (D07 + D08-Q3 + 1A):
 * AGENT_<ROLE> -> GLOBAL_DEFAULT -> read-only legacy CAREER_DIALOGUE.
 * Explicit broken binding fails closed with the stable business error code.
 *
 * 1A default-native path (HARNESS_OPTIMIZATION_ROADMAP): Codex ACCOUNT_LOGIN
 * connections automatically execute as NATIVE_CODEX_V1 by default unless the
 * caller explicitly opted into the diagnostic/legacy app-orchestrated path
 * (`forceAppOrchestrated: true`). When Codex native readiness fails (CLI
 * missing, version mismatch, model unsupported, auth expired/disconnected),
 * this throws honestly and NEVER silently downgrades to APP_ORCHESTRATED.
 */
export type UnifiedExplicitSelection = {
  connectionId: string;
  model: string;
};

export async function resolveUnifiedStepConfig(
  userId: string,
  step: PlannedRouteStep,
  options: {
    conversationId: string;
    /** Explicit model pick locked onto the unified conversation via the composer model picker. */
    explicitSelection?: UnifiedExplicitSelection | null;
    /** Explicit diagnostic or legacy opt-out to run Codex via APP_ORCHESTRATED. */
    forceAppOrchestrated?: boolean;
    /** @deprecated Legacy alias; false maps to forceAppOrchestrated. */
    preferNative?: boolean;
  },
  db: PrismaClient = prisma,
): Promise<ResolvedUnifiedStepTarget> {
  const connectionSelect = {
    id: true,
    status: true,
    backendKind: true,
    provider: true,
    authType: true,
    credentialRef: true,
    runtimeProfileRef: true,
    accountIdentity: true,
    archivedAt: true,
  } as const;

  let selectedConnectionId: string;
  let selectedModel: string;
  let selectedProvider: string;
  let selectedBackendKind: string;
  let configSource: UnifiedConfigSource;
  let isManaged = false;
  let connection: {
    id: string;
    status: string;
    backendKind: string;
    provider: string;
    authType: string;
    credentialRef: string | null;
    runtimeProfileRef: string | null;
    accountIdentity: string | null;
    archivedAt: Date | null;
  } | null;

  if (options.explicitSelection?.connectionId && options.explicitSelection?.model) {
    connection = await db.aIConnection.findFirst({
      where: { id: options.explicitSelection.connectionId, userId },
      select: connectionSelect,
    });
    if (!connection || connection.archivedAt) {
      throw new AIBusinessError(
        AI_BUSINESS_ERROR_CODES.ASSIGNED_CONNECTION_UNAVAILABLE,
        `Selected connection for ${step.role} is unavailable.`,
      );
    }
    selectedConnectionId = connection.id;
    selectedModel = options.explicitSelection.model;
    selectedProvider = connection.provider;
    selectedBackendKind = connection.backendKind;
    configSource = "explicit";
  } else {
    const purpose = agentRoleAssignmentPurpose(step.role);
    const resolution = await resolveBusinessAIConfig({ userId, purpose }, db);
    if (resolution.status === "INVALID_ASSIGNMENT") {
      throw new AIBusinessError(
        resolution.code,
        `Model configuration for ${step.role} is unavailable (${resolution.code}). Update it in Settings > Model Configuration.`,
      );
    }
    if (resolution.status !== "RESOLVED") {
      throw new AIBusinessError(
        AI_BUSINESS_ERROR_CODES.ASSIGNED_CONNECTION_UNAVAILABLE,
        `No model configured for ${step.role} or Default Model. Configure one in Settings > Model Configuration.`,
      );
    }

    connection = await db.aIConnection.findFirst({
      where: { id: resolution.connectionId, userId },
      select: connectionSelect,
    });
    if (!connection || connection.archivedAt) {
      throw new AIBusinessError(
        AI_BUSINESS_ERROR_CODES.ASSIGNED_CONNECTION_UNAVAILABLE,
        `Connection for ${step.role} is unavailable.`,
      );
    }
    selectedConnectionId = resolution.connectionId;
    selectedModel = resolution.model;
    selectedProvider = resolution.provider;
    selectedBackendKind = resolution.backendKind;
    configSource = mapConfigSource(resolution);
    isManaged = isManagedResolution(resolution);
  }
  const cls = classifyAIConnection(connection);
  if (cls === "INVALID") {
    throw new AIBusinessError(
      AI_BUSINESS_ERROR_CODES.UNSUPPORTED_PROVIDER_RUNTIME_COMBINATION,
      `Connection for ${step.role} has no usable identity.`,
    );
  }
  if (cls === "MANAGED") {
    isManaged = true;
  }

  let executionPath: typeof APP_PATH | typeof NATIVE_PATH = APP_PATH;
  const useAppFallback =
    options.forceAppOrchestrated === true || options.preferNative === false;
  if (
    !useAppFallback &&
    cls === "ACCOUNT_LOGIN" &&
    connection.backendKind === "CODEX_RUNTIME"
  ) {
    if (connection.status === "REAUTH_REQUIRED") {
      throw new AIBusinessError(
        AI_BUSINESS_ERROR_CODES.REAUTH_REQUIRED,
        `Codex connection for ${step.role} requires re-authentication.`,
      );
    }
    if (connection.status === "DISCONNECTED") {
      throw new AIBusinessError(
        AI_BUSINESS_ERROR_CODES.CONNECTION_DISCONNECTED,
        `Codex connection for ${step.role} is disconnected.`,
      );
    }
    const report = await nativeReadinessReport(
      userId,
      connection.id,
      selectedModel,
      db,
    );
    if (!report.ok) {
      throw new AIBusinessError(
        "NATIVE_SESSION_UNAVAILABLE",
        "Native Codex session is not available for this connection, model or runtime version",
        undefined,
        report.details,
      );
    }
    executionPath = NATIVE_PATH;
  }

  // Pre-validate streaming readiness for non-native steps before starting Step 1 (D07 fail-fast).
  if (executionPath === APP_PATH) {
    await checkStreamingTurnReadiness({
      connection,
      model: selectedModel,
      userId,
    });
  }

  let managedAiProvenance: ManagedAiProvenanceV1 | undefined;
  if (isManaged) {
    const bindInput = {
      userId,
      connectionId: selectedConnectionId,
      model: selectedModel,
      business: "CAREER_DIALOGUE",
      resourceKey: `conversation:${options.conversationId}`,
    };
    const cached = getCachedManagedBinding(bindInput);
    if (cached) {
      managedAiProvenance = cached;
    } else {
      const lock = await bindManagedBusinessLock(bindInput);
      managedAiProvenance =
        decodeManagedAiProvenance(lock.managedAiProvenance) ?? undefined;
      if (managedAiProvenance) {
        setCachedManagedBinding(bindInput, managedAiProvenance);
      }
    }
  }

  return {
    role: step.role,
    objective: step.objective,
    connectionId: selectedConnectionId,
    model: selectedModel,
    provider: selectedProvider,
    backendKind: selectedBackendKind,
    executionPath,
    configSource,
    connectionClass: cls,
    managedAiProvenance,
  };
}

/**
 * Turn-entry fail-fast pre-check (D07 §2.9.1 & §2.9.3):
 * Validates and locks ALL planned steps BEFORE executing Step 1 so a broken
 * Step 2 configuration aborts cleanly without burning Step 1 tokens.
 */
export async function precheckUnifiedPlanSteps(
  userId: string,
  steps: readonly PlannedRouteStep[],
  options: {
    conversationId: string;
    explicitSelection?: UnifiedExplicitSelection | null;
    forceAppOrchestrated?: boolean;
    preferNative?: boolean;
  },
  db: PrismaClient = prisma,
): Promise<ResolvedUnifiedStepTarget[]> {
  const locked: ResolvedUnifiedStepTarget[] = [];
  for (const step of steps) {
    const target = await resolveUnifiedStepConfig(userId, step, options, db);
    locked.push(target);
  }
  return locked;
}
