"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, CheckCircle2, ChevronDown, ExternalLink, Loader2, RefreshCw, Unplug } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useI18n } from "@/i18n";
import { emailCopy } from "@/lib/extensions/email/copy";
import type { EmailExtensionState } from "@/lib/extensions/email/service";
import type { ProposalListItem } from "@/lib/extensions/email/proposal";
import { EMAIL_ERROR } from "@/lib/extensions/email/types";
import {
  confirmEmailIntakeProposalAction,
  connectNeteaseAction,
  disconnectEmailConnectionAction,
  dismissEmailIntakeProposalAction,
  getEmailExtensionStateAction,
  startGmailConnectAction,
  startOutlookConnectAction,
  syncEmailConnectionAction,
} from "@/actions/emailExtension.actions";

type Copy = Record<string, string>;

function errorKey(code: string | null | undefined, t: Copy, provider?: string): string {
  if (!code) return t["error.generic"];
  // Provider-specific overrides (error.gmail.* / error.outlook.*) win over the
  // shared copy so e.g. a reauth hint names the right provider.
  if (provider) {
    const providerKey = `error.${provider.toLowerCase()}.${code}`;
    if (t[providerKey]) return t[providerKey];
  }
  const key = `error.${code}`;
  return t[key] ?? t["error.generic"];
}

export function EmailExtensionClient() {
  const { locale, formatDateTime } = useI18n();
  const t = useMemo(() => emailCopy(locale) as Copy, [locale]);
  const [state, setState] = useState<EmailExtensionState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [scanFeedback, setScanFeedback] = useState<{ message: string; error: boolean; inline: boolean } | null>(null);
  const [addMailboxOpen, setAddMailboxOpen] = useState<boolean | null>(null);
  const [neteaseError, setNeteaseError] = useState<string | null>(null);
  const [verifiedNeteaseId, setVerifiedNeteaseId] = useState<string | null>(null);
  const verificationFeedbackRef = useRef<HTMLDivElement>(null);
  const [outlookAuthUrl, setOutlookAuthUrl] = useState<string | null>(null);
  const [gmailAuthUrl, setGmailAuthUrl] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [authCode, setAuthCode] = useState("");
  const [matchChoice, setMatchChoice] = useState<Record<string, string>>({});

  const refresh = useCallback(async () => {
    const result = await getEmailExtensionStateAction();
    if (result.success) setState(result.data);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const outlookConnecting =
    state?.connections.some(
      (connection) => connection.provider === "OUTLOOK" && connection.oauthPending,
    ) ?? false;
  const gmailConnecting =
    state?.connections.some(
      (connection) => connection.provider === "GMAIL" && connection.oauthPending,
    ) ?? false;
  const oauthConnecting = outlookConnecting || gmailConnecting;

  // Provider consent opens in the system browser while this desktop page
  // stays open. Refresh on return focus, and poll while a first-connect flow
  // is pending so success/failure appears without a manual reload.
  useEffect(() => {
    const onFocus = () => {
      void refresh();
    };
    window.addEventListener("focus", onFocus);
    const timer = oauthConnecting ? window.setInterval(onFocus, 2000) : undefined;
    return () => {
      window.removeEventListener("focus", onFocus);
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [refresh, oauthConnecting]);

  useEffect(() => {
    if (verifiedNeteaseId) verificationFeedbackRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [verifiedNeteaseId]);

  const connect = async () => {
    setBusy("connect");
    setActionError(null);
    setScanFeedback(null);
    setNeteaseError(null);
    setVerifiedNeteaseId(null);
    setAddMailboxOpen(true);
    const accountEmail = email.trim().toLowerCase();
    try {
      const result = await connectNeteaseAction({ accountEmail, authCode });
      if (result.success) {
        setState(result.data);
        setAuthCode("");
        const verified = result.data.connections.find((connection) =>
          connection.provider === "NETEASE" && connection.accountEmail === accountEmail && connection.status === "CONNECTED",
        );
        setVerifiedNeteaseId(verified?.id ?? null);
      } else {
        setNeteaseError(result.code ?? "unknown");
      }
    } catch {
      setNeteaseError("unknown");
    } finally {
      setBusy(null);
    }
  };

  const connectOutlook = async () => {
    setBusy("outlook-connect");
    setActionError(null);
    setScanFeedback(null);
    try {
      const result = await startOutlookConnectAction();
      if (!result.success) {
        setActionError(errorKey(result.code, t, "OUTLOOK"));
        return;
      }
      // Keep a clickable fallback: browsers may block a popup opened after
      // the async server-action round trip.
      setOutlookAuthUrl(result.data.authorizationUrl);
      setAddMailboxOpen(true);
      await refresh();
      window.open(result.data.authorizationUrl, "_blank", "noopener,noreferrer");
    } finally {
      setBusy(null);
    }
  };

  const connectGmail = async () => {
    setBusy("gmail-connect");
    setActionError(null);
    setScanFeedback(null);
    try {
      const result = await startGmailConnectAction();
      if (!result.success) {
        setActionError(errorKey(result.code, t, "GMAIL"));
        return;
      }
      setGmailAuthUrl(result.data.authorizationUrl);
      setAddMailboxOpen(true);
      await refresh();
      window.open(result.data.authorizationUrl, "_blank", "noopener,noreferrer");
    } finally {
      setBusy(null);
    }
  };

  const disconnect = async (connectionId: string, provider: string) => {
    setBusy(`disconnect:${connectionId}`);
    setActionError(null);
    try {
      const result = await disconnectEmailConnectionAction({ connectionId });
      if (result.success) {
        setState(result.data);
        if (connectionId === verifiedNeteaseId) {
          setVerifiedNeteaseId(null);
          setScanFeedback(null);
        }
        if (provider === "OUTLOOK") setOutlookAuthUrl(null);
        if (provider === "GMAIL") setGmailAuthUrl(null);
      } else setActionError(errorKey(result.code, t, provider));
    } finally {
      setBusy(null);
    }
  };

  const sync = async (connectionId: string, provider: string, inline = false) => {
    setBusy(`sync:${connectionId}`);
    setActionError(null);
    setScanFeedback(null);
    try {
      const result = await syncEmailConnectionAction({ connectionId });
      if (result.success) {
        setState(result.data.state);
        const s = result.data.summary;
        setScanFeedback({
          message: `${t["sync.summary"]}: ${s.fetched} ${t["sync.fetched"]}, ${s.proposalsCreated} ${t["sync.proposals"]}, ${s.skippedNoise} ${t["sync.skipped"]}, ${s.errors} ${t["sync.errors"]}${s.aiUnavailable ? " — " + t["sync.aiUnavailable"] : ""}`,
          error: false,
          inline,
        });
      } else {
        setScanFeedback({ message: errorKey(result.code, t, provider), error: true, inline });
      }
    } catch {
      setScanFeedback({ message: t["error.generic"], error: true, inline });
    } finally {
      setBusy(null);
    }
  };

  const confirm = async (proposal: ProposalListItem) => {
    setBusy(`confirm:${proposal.id}`);
    setActionError(null);
    try {
      const choice = matchChoice[proposal.id];
      const useMatch =
        choice && choice !== "draft" ? { jobOpportunityId: choice } : { createDraft: true };
      const result = await confirmEmailIntakeProposalAction({
        proposalId: proposal.id,
        confirm: useMatch,
      });
      if (result.success) await refresh();
      else setActionError(errorKey(result.code, t));
    } finally {
      setBusy(null);
    }
  };

  const dismiss = async (proposalId: string) => {
    setBusy(`dismiss:${proposalId}`);
    try {
      const result = await dismissEmailIntakeProposalAction({ proposalId });
      if (result.success) await refresh();
      else setActionError(errorKey(result.code, t));
    } finally {
      setBusy(null);
    }
  };

  const connections = state?.connections ?? [];
  const proposals = state?.pendingProposals ?? [];
  const outlookConfigured = state?.capabilities.outlook === true;
  const gmailConfigured = state?.capabilities.gmail === true;
  const showAddMailbox = addMailboxOpen ?? (state !== null && (connections.length === 0 || oauthConnecting));
  const verifiedNetease = connections.find((connection) => connection.id === verifiedNeteaseId);
  const emailError = neteaseError === EMAIL_ERROR.AUTH_INVALID || neteaseError === EMAIL_ERROR.UNSUPPORTED_MAILBOX;
  const authCodeError = neteaseError === EMAIL_ERROR.AUTH_CODE_INVALID;
  const scanMessage = scanFeedback && (
    <p role={scanFeedback.error ? "alert" : "status"} className={scanFeedback.error ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>
      {scanFeedback.message}
    </p>
  );

  return (
    <div className="space-y-6">
      <div>
        <Link
          href="/dashboard/extensions"
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          {t["page.back"]}
        </Link>
        <h1 className="mt-2 text-xl font-semibold">{t["page.title"]}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{t["page.subtitle"]}</p>
      </div>

      {actionError ? (
        <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {actionError}
        </p>
      ) : null}
      {scanFeedback?.inline === false ? scanMessage : null}

      {connections.length > 0 && (
        <section aria-labelledby="email-connections-heading" className="space-y-3">
          <h2 id="email-connections-heading" className="text-base font-semibold">{t["connections.title"]}</h2>
          {connections.map((connection) => (
            <Card key={connection.id}>
              <CardHeader className="flex-row items-center justify-between space-y-0">
                <CardTitle className="text-base">
                  {connection.accountEmail.startsWith("pending:")
                    ? connection.provider === "GMAIL"
                      ? t["gmail.pendingAccount"]
                      : t["outlook.pendingAccount"]
                    : connection.accountEmail}
                </CardTitle>
                <Badge variant={connection.status === "CONNECTED" ? "default" : "secondary"}>
                  {t[`status.${connection.status === "REAUTH_REQUIRED" ? "reauth_required" : connection.status.toLowerCase()}`] ??
                    connection.status}
                </Badge>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="text-sm text-muted-foreground">
                  {t["status.lastSync"]}:{" "}
                  {connection.lastSyncAt ? formatDateTime(connection.lastSyncAt) : "—"}
                </div>
                <div className="text-xs text-muted-foreground">
                  {t["status.lastVerified"]}:{" "}
                  {connection.lastVerifiedAt ? formatDateTime(connection.lastVerifiedAt) : "—"}
                </div>
                {connection.lastError ? (
                  <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                    {errorKey(connection.lastError, t, connection.provider)}
                  </p>
                ) : null}
                <div className="flex flex-wrap gap-2">
                  {connection.provider === "OUTLOOK" ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void connectOutlook()}
                      disabled={busy !== null || !outlookConfigured}
                    >
                      {busy === "outlook-connect" ? (
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      ) : null}
                      {connection.status === "REAUTH_REQUIRED"
                        ? t["connection.reauth"]
                        : t["connection.reconnect"]}
                    </Button>
                  ) : null}
                  {connection.provider === "GMAIL" ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void connectGmail()}
                      disabled={busy !== null || !gmailConfigured}
                    >
                      {busy === "gmail-connect" ? (
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      ) : null}
                      {connection.status === "REAUTH_REQUIRED"
                        ? t["connection.reauth"]
                        : t["connection.reconnect"]}
                    </Button>
                  ) : null}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void sync(connection.id, connection.provider)}
                    disabled={busy !== null || connection.status !== "CONNECTED"}
                  >
                    {busy === `sync:${connection.id}` ? (
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    ) : (
                      <RefreshCw className="mr-2 h-4 w-4" />
                    )}
                    {busy === `sync:${connection.id}` ? t["connection.syncing"] : t["connection.sync"]}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => void disconnect(connection.id, connection.provider)}
                    disabled={busy !== null}
                  >
                    <Unplug className="mr-2 h-4 w-4" />
                    {t["connection.disconnect"]}
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">{t["connection.disconnectHint"]}</p>
              </CardContent>
            </Card>
          ))}
        </section>
      )}

      <section aria-labelledby="add-mailbox-label" className="space-y-3">
        <h2 aria-labelledby="add-mailbox-label">
          <Button
            variant="outline"
            className="h-auto min-h-10 w-full justify-between whitespace-normal text-left text-base font-semibold"
            aria-expanded={showAddMailbox}
            aria-controls="add-mailbox-content"
            onClick={() => setAddMailboxOpen(!showAddMailbox)}
            disabled={busy === "connect"}
          >
            <span id="add-mailbox-label">{t["connect.addMailbox"]}</span>
            <ChevronDown aria-hidden className={showAddMailbox ? "h-4 w-4 rotate-180" : "h-4 w-4"} />
          </Button>
        </h2>
        <div id="add-mailbox-content" hidden={!showAddMailbox} className="space-y-3">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">{t["connect.title"]}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <p className="text-sm text-muted-foreground">{t["connect.subtitle"]}</p>
              <div className="space-y-1.5">
                <Label htmlFor="email-address">{t["connect.email"]}</Label>
                <Input
                  id="email-address"
                  type="email"
                  value={email}
                  onChange={(event) => {
                    setEmail(event.target.value);
                    setNeteaseError(null);
                  }}
                  placeholder={t["connect.emailPlaceholder"]}
                  autoComplete="off"
                  disabled={busy === "connect"}
                  aria-invalid={emailError || undefined}
                  aria-describedby={emailError ? "email-address-error" : undefined}
                />
                {emailError && <p id="email-address-error" role="alert" className="text-sm text-destructive">{errorKey(neteaseError, t)}</p>}
              </div>
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label htmlFor="email-auth-code">{t["connect.authCode"]}</Label>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                    <a
                      href="https://mail.163.com/"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-primary hover:underline"
                    >
                      {t["connect.open163"]}
                      <ExternalLink className="h-3 w-3" />
                    </a>
                    <a
                      href="https://mail.126.com/"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-primary hover:underline"
                    >
                      {t["connect.open126"]}
                      <ExternalLink className="h-3 w-3" />
                    </a>
                    <a
                      href="https://www.yeah.net/"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-primary hover:underline"
                    >
                      {t["connect.openYeah"]}
                      <ExternalLink className="h-3 w-3" />
                    </a>
                    <a
                      href="https://help.mail.163.com/faqDetail.do?code=d7a5dc8471cd0c0e8b4b8f4f8e49998b374173cfe9171305fa1ce630d7f67ac2a5feb28b66796d3b"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground hover:underline"
                    >
                      {t["connect.authCodeHelp"]}
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  </div>
                </div>
                <Input
                  id="email-auth-code"
                  type="password"
                  value={authCode}
                  onChange={(event) => {
                    setAuthCode(event.target.value);
                    if (!emailError) setNeteaseError(null);
                  }}
                  placeholder={t["connect.authCodePlaceholder"]}
                  autoComplete="off"
                  disabled={busy === "connect"}
                  aria-invalid={authCodeError || undefined}
                  aria-describedby={authCodeError ? "email-auth-code-error email-auth-code-guide" : "email-auth-code-guide"}
                />
                {authCodeError && <p id="email-auth-code-error" role="alert" className="text-sm text-destructive">{errorKey(neteaseError, t)}</p>}
                <p id="email-auth-code-guide" className="text-xs text-muted-foreground">{t["connect.authCodeGuide"]}</p>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <Button
                  onClick={() => void connect()}
                  disabled={busy !== null || email.trim() === "" || authCode.trim() === ""}
                >
                  {busy === "connect" ? <Loader2 aria-hidden className="mr-2 h-4 w-4 animate-spin" /> : null}
                  {t[busy === "connect" ? "connect.verifying" : "connect.submit"]}
                </Button>
                {verifiedNetease && (
                  <div ref={verificationFeedbackRef} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 scroll-m-4">
                    <p role="status" className="flex min-w-0 items-center gap-2 text-sm font-medium text-success">
                      <CheckCircle2 aria-hidden className="h-4 w-4 shrink-0" />
                      <span className="break-all">{t["connect.verified"].replace("{email}", () => verifiedNetease.accountEmail)}</span>
                    </p>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void sync(verifiedNetease.id, verifiedNetease.provider, true)}
                      disabled={busy !== null || verifiedNetease.status !== "CONNECTED"}
                    >
                      {t[busy === `sync:${verifiedNetease.id}` ? "connection.syncing" : "connection.sync"]}
                    </Button>
                  </div>
                )}
              </div>
              {neteaseError && !emailError && !authCodeError && <p role="alert" className="text-sm text-destructive">{errorKey(neteaseError, t)}</p>}
              {scanFeedback?.inline ? scanMessage : null}
              <p className="text-xs text-muted-foreground">{t["connect.hint"]}</p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">{t["outlook.title"]}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <p className="text-sm text-muted-foreground">{t["outlook.subtitle"]}</p>
              <div className="flex flex-wrap gap-2">
                {outlookAuthUrl ? (
                  <Button asChild variant="outline">
                    <a href={outlookAuthUrl} target="_blank" rel="noopener noreferrer">
                      {t["outlook.openAuthorize"]}
                    </a>
                  </Button>
                ) : null}
                <Button
                  onClick={() => void connectOutlook()}
                  disabled={busy !== null || !outlookConfigured}
                >
                  {busy === "outlook-connect" ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : null}
                  {outlookConnecting ? t["outlook.connecting"] : t["outlook.connect"]}
                </Button>
              </div>
              {!outlookConfigured && state ? (
                <p className="text-xs text-muted-foreground">{t["outlook.unavailable"]}</p>
              ) : (
                <p className="text-xs text-muted-foreground">{t["outlook.hint"]}</p>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">{t["gmail.title"]}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <p className="text-sm text-muted-foreground">{t["gmail.subtitle"]}</p>
              <div className="flex flex-wrap gap-2">
                {gmailAuthUrl ? (
                  <Button asChild variant="outline">
                    <a href={gmailAuthUrl} target="_blank" rel="noopener noreferrer">
                      {t["gmail.openAuthorize"]}
                    </a>
                  </Button>
                ) : null}
                <Button
                  onClick={() => void connectGmail()}
                  disabled={busy !== null || !gmailConfigured}
                >
                  {busy === "gmail-connect" ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : null}
                  {gmailConnecting ? t["gmail.connecting"] : t["gmail.connect"]}
                </Button>
              </div>
              {!gmailConfigured && state ? (
                <p className="text-xs text-muted-foreground">{t["gmail.unavailable"]}</p>
              ) : (
                <p className="text-xs text-muted-foreground">{t["gmail.hint"]}</p>
              )}
            </CardContent>
          </Card>
        </div>
      </section>

      <div className="space-y-3">
        <h2 className="text-base font-semibold">{t["proposals.title"]}</h2>
        {proposals.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t["proposals.empty"]}</p>
        ) : (
          proposals.map((proposal) => (
            <Card key={proposal.id}>
              <CardHeader className="flex-row items-center justify-between space-y-0">
                <CardTitle className="text-base">
                  {proposal.source.subject ?? "—"}
                </CardTitle>
                <Badge variant="outline">
                  {(t[`kind.${proposal.kind}`] as string | undefined) ?? proposal.kind} ·{" "}
                  {t["proposals.confidence"]} {proposal.confidence}
                </Badge>
              </CardHeader>
              <CardContent className="space-y-3">
                {proposal.extraction.summary ? (
                  <p className="text-sm">{proposal.extraction.summary}</p>
                ) : null}
                <div className="grid grid-cols-2 gap-2 text-sm">
                  <div>
                    <span className="text-muted-foreground">{t["proposals.company"]}: </span>
                    {proposal.extraction.companyName ?? "—"}
                  </div>
                  <div>
                    <span className="text-muted-foreground">{t["proposals.jobTitle"]}: </span>
                    {proposal.extraction.jobTitle ?? "—"}
                  </div>
                  <div className="col-span-2">
                    <span className="text-muted-foreground">{t["proposals.eventTime"]}: </span>
                    {proposal.extraction.eventTime ?? "—"}
                  </div>
                </div>

                {proposal.matches.length > 0 ? (
                  <div className="space-y-1.5">
                    <p className="text-sm text-muted-foreground">{t["proposals.matchTitle"]}</p>
                    <select
                      className="w-full rounded-md border bg-background px-2 py-1.5 text-sm"
                      value={matchChoice[proposal.id] ?? (proposal.matches[0]?.jobOpportunityId ?? "draft")}
                      onChange={(event) =>
                        setMatchChoice((prev) => ({ ...prev, [proposal.id]: event.target.value }))
                      }
                    >
                      {proposal.matches.map((match) => (
                        <option key={match.jobOpportunityId} value={match.jobOpportunityId}>
                          {match.companyName} · {match.title} ({match.score})
                        </option>
                      ))}
                      <option value="draft">{t["proposals.createDraft"]}</option>
                    </select>
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">{t["proposals.noMatch"]}</p>
                )}

                <div className="flex gap-2">
                  <Button
                    size="sm"
                    onClick={() => void confirm(proposal)}
                    disabled={busy !== null}
                  >
                    {busy === `confirm:${proposal.id}` ? (
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    ) : null}
                    {t["proposals.confirm"]}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => void dismiss(proposal.id)}
                    disabled={busy !== null}
                  >
                    {t["proposals.dismiss"]}
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))
        )}
      </div>
    </div>
  );
}
