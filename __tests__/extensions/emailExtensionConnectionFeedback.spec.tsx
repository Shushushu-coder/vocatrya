import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EmailExtensionClient } from "@/components/extensions/EmailExtensionClient";
import { connectNeteaseAction, getEmailExtensionStateAction, syncEmailConnectionAction } from "@/actions/emailExtension.actions";
import type { EmailExtensionState } from "@/lib/extensions/email/service";

vi.mock("@/i18n", () => ({ useI18n: () => ({ locale: "en", formatDateTime: (value: string) => value }) }));
vi.mock("@/actions/emailExtension.actions", () => ({
  connectNeteaseAction: vi.fn(),
  getEmailExtensionStateAction: vi.fn(),
  syncEmailConnectionAction: vi.fn(),
}));

const emptyState: EmailExtensionState = {
  connections: [], pendingProposals: [], capabilities: { netease: true, outlook: false, gmail: false },
};
const connectedState: EmailExtensionState = {
  ...emptyState,
  connections: [{
    id: "netease-1", provider: "NETEASE", accountEmail: "candidate@163.com", status: "CONNECTED",
    oauthPending: false, lastSyncAt: null, lastVerifiedAt: null, lastError: null, connectedAt: null,
  }],
};

beforeEach(() => {
  vi.mocked(getEmailExtensionStateAction).mockResolvedValue({ success: true, data: emptyState });
});

async function enterCredentials(user: ReturnType<typeof userEvent.setup>) {
  await user.type(await screen.findByLabelText("Mailbox address"), "Candidate@163.com");
  await user.type(screen.getByLabelText("Authorization code", { exact: true }), "test-code");
  await user.click(screen.getByRole("button", { name: "Verify and connect" }));
}

it("keeps verification and the first scan beside the NetEase form after connecting", async () => {
  let finishVerification!: (result: Awaited<ReturnType<typeof connectNeteaseAction>>) => void;
  vi.mocked(connectNeteaseAction).mockReturnValueOnce(new Promise((resolve) => { finishVerification = resolve; }));
  vi.mocked(syncEmailConnectionAction).mockResolvedValueOnce({ success: false, code: "EMAIL_TIMEOUT" });
  const user = userEvent.setup();
  render(<EmailExtensionClient />);

  await enterCredentials(user);
  expect(screen.getByRole("button", { name: "Verifying…" })).toBeDisabled();
  expect(connectNeteaseAction).toHaveBeenCalledTimes(1);
  finishVerification({ success: true, data: connectedState });

  const status = await screen.findByRole("status");
  expect(status).toHaveTextContent("Connected as candidate@163.com");
  expect(screen.getByLabelText("Authorization code", { exact: true })).toHaveValue("");
  const addMailbox = screen.getByRole("region", { name: "Add mailbox" });
  expect(addMailbox).toContainElement(status);
  await user.click(within(addMailbox).getByRole("button", { name: "Scan now" }));
  expect(syncEmailConnectionAction).toHaveBeenCalledWith({ connectionId: "netease-1" });
  expect(await within(addMailbox).findByRole("alert")).toHaveTextContent(/did not respond in time/i);
});

it("associates a rejected authorization code with its field", async () => {
  vi.mocked(connectNeteaseAction).mockResolvedValueOnce({ success: false, code: "EMAIL_AUTH_CODE_INVALID" });
  const user = userEvent.setup();
  render(<EmailExtensionClient />);

  await enterCredentials(user);
  const authCode = screen.getByLabelText("Authorization code", { exact: true });
  expect(await screen.findByRole("alert")).toHaveTextContent(/Check IMAP is enabled/i);
  expect(authCode).toHaveAttribute("aria-invalid", "true");
  expect(authCode).toHaveAccessibleDescription(/mailbox rejected the authorization code/i);
  await user.type(authCode, "2");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("shows existing accounts before the collapsed provider group", async () => {
  vi.mocked(getEmailExtensionStateAction).mockResolvedValue({ success: true, data: connectedState });
  const user = userEvent.setup();
  render(<EmailExtensionClient />);

  const accounts = await screen.findByRole("region", { name: "Connected mailboxes" });
  const addMailbox = screen.getByRole("button", { name: "Add mailbox" });
  expect(accounts.compareDocumentPosition(addMailbox) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(addMailbox).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("button", { name: "Verify and connect" })).not.toBeInTheDocument();
  await user.click(addMailbox);
  expect(screen.getByRole("button", { name: "Verify and connect" })).toBeVisible();
  expect(screen.getByRole("heading", { name: "Connect Outlook" })).toBeVisible();
  expect(screen.getByRole("heading", { name: "Connect Gmail" })).toBeVisible();
});
