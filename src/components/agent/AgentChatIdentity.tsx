"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Lock, ChevronDown } from "lucide-react";
import { listEligibleChatModels } from "@/actions/agentChat.actions";
import { useAgentChat } from "@/components/agent/AgentChatProvider";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useI18n } from "@/i18n";
import type {
  EligibleChatModel,
  ExplicitModelSelection,
} from "@/lib/agent/chatTypes";

// Lives in the composer toolbar (AWU-MODEL). The popover opens upward, and a
// pick on an existing conversation starts a new draft carrying the composer's
// draft text, MANUAL context and paste chip (D1) — never a silent resend.
// Under 1A, Codex accounts automatically use NATIVE_CODEX_V1 by default so the
// old dual-track "Start Codex native" button is retired in favor of a compact
// diagnostic fallback to APP_ORCHESTRATED when needed.
export function AgentChatIdentity({ compact = false }: { compact?: boolean }) {
  const { t } = useI18n();
  const {
    conversationId,
    identity,
    setDraftModel,
    startNewConversation,
    nativeSession,
    forceAppOrchestrated,
    modelPickerNonce,
  } = useAgentChat();
  const [open, setOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const [models, setModels] = useState<EligibleChatModel[]>([]);

  // Same mount-vs-bump rule as AgentAddContextMenu: the nonce outlives the
  // toolbar remount that carries it, so the value at mount is already seen.
  const seenPickerNonceRef = useRef(modelPickerNonce);
  useEffect(() => {
    if (modelPickerNonce === seenPickerNonceRef.current) return;
    seenPickerNonceRef.current = modelPickerNonce;
    setPicking(true);
    setOpen(true);
  }, [modelPickerNonce]);

  useEffect(() => {
    if (!open || nativeSession) return;
    let cancelled = false;
    void listEligibleChatModels().then((result) => {
      if (cancelled || !result.success || !result.data) return;
      setModels(result.data);
    });
    return () => {
      cancelled = true;
    };
  }, [open, nativeSession]);

  const locked = Boolean(conversationId) && identity.locked;
  const legacy = Boolean(conversationId) && identity.persistedLegacy;
  const label = nativeSession
    ? t("nativeSession.badge")
    : legacy
    ? identity.model
      ? t("agent.legacyIdentity", { model: identity.model })
      : t("agent.legacyIdentityUnknown")
    : identity.model && identity.displayName
      ? t("agent.identityPair", {
          model: identity.model,
          connection: identity.displayName,
        })
      : (identity.model ?? t(identity.code === "AI_NOT_CONFIGURED" ? "agent.configureAi" : "agent.selectModel"));

  const choose = (model: EligibleChatModel) => {
    const selection: ExplicitModelSelection = {
      connectionId: model.connectionId,
      model: model.model,
    };
    setOpen(false);
    setPicking(false);
    if (conversationId) {
      void startNewConversation({ explicit: selection, carry: true });
      return;
    }
    setDraftModel(selection);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setPicking(false);
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="agent-identity"
          className={`flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-full border px-2.5 text-xs text-foreground hover:bg-muted ${compact ? "max-w-full" : "max-w-sm"}`}
          title={label}
          aria-expanded={open}
          aria-label={label || t("agent.selectModel")}
        >
          {locked ? <Lock className="h-3 w-3 shrink-0" aria-hidden /> : null}
          <span className="min-w-0 truncate">{label}</span>
          <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-72 space-y-2 p-3">
        {nativeSession ? (
          <>
            <p className="text-sm font-medium">{t("nativeSession.entry")}</p>
            <p className="text-xs text-muted-foreground">
              {t("nativeSession.textOnly")}
            </p>
            {identity.model ? (
              <p className="text-xs text-muted-foreground">{identity.model}</p>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setOpen(false);
                void startNewConversation({ carry: true });
              }}
            >
              {t("nativeSession.leave")}
            </Button>
          </>
        ) : locked && !picking ? (
          <>
            <p className="text-sm">
              {t("agent.lockTitle", { model: identity.model ?? "" })}
            </p>
            <p className="text-xs text-muted-foreground">{t("agent.lockBody")}</p>
            <p className="text-xs text-muted-foreground">{t("agent.lockCarry")}</p>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setPicking(true)}
            >
              {t("agent.useOtherModel")}
            </Button>
          </>
        ) : legacy && !picking ? (
          <p className="text-sm">{label}</p>
        ) : (
          <>
            <p className="text-xs text-muted-foreground">
              {conversationId ? t("agent.useOtherModel") : t("agent.modelForNew")}
            </p>
            <div className="max-h-56 space-y-1 overflow-y-auto">
              {models.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {t("agent.noEligibleModels")}
                </p>
              ) : (
                models.map((model) => (
                  <button
                    key={`${model.connectionId}:${model.model}`}
                    type="button"
                    className="block w-full truncate rounded-sm px-2 py-1.5 text-left text-sm hover:bg-muted"
                    onClick={() => choose(model)}
                  >
                    {t("agent.identityPair", {
                      model: model.model,
                      connection: model.displayName,
                    })}
                  </button>
                ))
              )}
            </div>
            {models.length === 0 && (
              <Button asChild size="sm" variant="outline">
                <Link href="/dashboard/settings?section=ai-services">{t("agent.goToAiSettings")}</Link>
              </Button>
            )}
            <div className="border-t pt-2">
              {forceAppOrchestrated ? (
                <div className="space-y-1.5 px-2 py-1" data-testid="agent-app-fallback-status">
                  <p className="text-xs text-muted-foreground">
                    {t("nativeSession.appFallbackActive")}
                  </p>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    onClick={() => {
                      setOpen(false);
                      setPicking(false);
                      void startNewConversation({ carry: true });
                    }}
                  >
                    {t("nativeSession.backToDefault")}
                  </Button>
                </div>
              ) : (
                <button
                  type="button"
                  data-testid="agent-app-orchestrated-fallback"
                  className="block w-full rounded-sm px-2 py-1.5 text-left hover:bg-muted"
                  onClick={() => {
                    setOpen(false);
                    setPicking(false);
                    void startNewConversation({
                      forceAppOrchestrated: true,
                      carry: true,
                    });
                  }}
                >
                  <span className="block truncate text-xs font-medium text-foreground">
                    {t("nativeSession.useAppFallback")}
                  </span>
                  <span className="block truncate text-[11px] text-muted-foreground">
                    {t("nativeSession.appFallbackHint")}
                  </span>
                </button>
              )}
            </div>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
