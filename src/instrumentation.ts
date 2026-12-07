export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    if (process.env.NEXT_PHASE !== "phase-production-build") {
      await logEffectiveCareerRuntime();
    }
    const { syncSchedulerState } = await import("@/lib/scheduler");
    await syncSchedulerState();
    // Harness task runner: durable discovery, not a startup-only sweep —
    // its interval re-claims QUEUED rows and expired leases for the whole
    // process lifetime.
    const { startHarnessRunner } = await import("@/lib/harness/runner");
    startHarnessRunner();
    const { startChatHistoryMaintenance } = await import("@/lib/agent/historyMaintenance");
    startChatHistoryMaintenance();
    // M3 lazy low-priority backfill: pre-M3 databases fill their search
    // mirror over a few ticks instead of an eager startup sweep.
    const { startConversationSearchIndexBackfill } = await import(
      "@/lib/agent/conversationSearchIndex.server"
    );
    startConversationSearchIndexBackfill();
    // EXT-EMAIL S4: user-opt-in automatic refresh while this app process is
    // running. The scheduler itself is in-process and performs no work for
    // connections whose durable per-account switch remains off.
    const { startEmailAutoRefreshScheduler } = await import(
      "@/lib/extensions/email/autoRefresh"
    );
    startEmailAutoRefreshScheduler();
  }
}

async function logEffectiveCareerRuntime(): Promise<void> {
  try {
    const prisma = (await import("@/lib/db")).default;
    const { resolveCareerRuntimeMode } = await import("@/lib/career/runtimeMode");
    const resolved = await resolveCareerRuntimeMode(prisma);
    const feature = resolved.featureEnabled ? "enabled" : "disabled";
    const line = [
      `state=${resolved.migrationStatus}`,
      `mode=${resolved.mode}`,
      `feature=${feature}`,
      `featureSource=${resolved.configSource.feature}`,
      `scope=${resolved.rolloutScope}`,
      `scopeSource=${resolved.configSource.scope}`,
      `writeFamily=${resolved.writeFamily}`,
    ].join(" ");
    console.info(`career-runtime ${line}`);
  } catch {
    console.info("career-runtime state=unavailable");
  }
}
