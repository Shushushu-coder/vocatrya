import { type Page } from "@playwright/test";
import { test, expect, uniqueName } from "./fixtures";
import { E2E_TEST_USER } from "./support/testUser";

// The chat writes nothing of its own to the DB — /api/ai/chat is stubbed, so
// the route's persistence and the model never run. No cleanup registration.

const SSE_HEADERS = {
  "content-type": "text/event-stream",
  "cache-control": "no-cache",
  "x-vercel-ai-ui-message-stream": "v1",
};

// Matches JsonToSseTransformStream: one `data: <json>` frame per chunk, then
// the [DONE] terminator DefaultChatTransport's parser stops on.
function sse(chunks: Record<string, unknown>[]): string {
  return (
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") +
    "data: [DONE]\n\n"
  );
}

function textTurn(text: string): Record<string, unknown>[] {
  return [
    { type: "start" },
    { type: "start-step" },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: text },
    { type: "text-end", id: "t1" },
    { type: "finish-step" },
    { type: "finish" },
  ];
}

const ADD_JOB_INPUT = {
  company: uniqueName("Northwind Trading"),
  jobTitle: uniqueName("Staff Platform Engineer"),
  location: "Remote",
  source: "Company website",
  jobUrl: "https://northwind.example/careers/42",
  salaryRange: "$190k – $220k",
  tags: ["kubernetes", "go"],
};

function approvalTurn(): Record<string, unknown>[] {
  return [
    { type: "start" },
    { type: "start-step" },
    { type: "tool-input-start", toolCallId: "call-1", toolName: "add_job" },
    {
      type: "tool-input-available",
      toolCallId: "call-1",
      toolName: "add_job",
      input: ADD_JOB_INPUT,
    },
    { type: "tool-approval-request", approvalId: "appr-1", toolCallId: "call-1" },
    { type: "finish-step" },
    { type: "finish" },
  ];
}

// The denial POST continues the SAME assistant message, so it must carry that
// message's id — exactly what the real route does via `originalMessages`.
function deniedTurn(messageId: string): Record<string, unknown>[] {
  return [
    { type: "start", messageId },
    { type: "start-step" },
    { type: "tool-output-denied", toolCallId: "call-1" },
    { type: "finish-step" },
    { type: "finish" },
  ];
}

async function openChat(page: Page) {
  // open() runs a real preflight fetch to check Ollama's reachability before
  // Send is enabled. Stub it so the panel doesn't depend on a live local
  // Ollama daemon — an unmocked call here raced the disabled Send button
  // against test steps and made "keeps the transcript..." flaky.
  await page.route("**/api/ai/ollama/tags", (route) =>
    route.fulfill({ contentType: "application/json", body: "{}" }),
  );
  await page.goto("/dashboard/myjobs");
  await page.getByRole("button", { name: "Open assistant" }).click();
  // A shared user can already have a transcript. New conversation is a client
  // draft and does not delete that history. Do not reload here: an unsaved
  // draft falls back to the newest saved conversation.
  await page.getByRole("button", { name: "New conversation" }).click();
  await expect(page.getByText("Start a job-search conversation with Vocatrya")).toBeVisible();
}

async function send(page: Page, text: string) {
  const box = page.getByRole("textbox", { name: /paste a job posting/i });
  await box.fill(text);
  await page.getByRole("button", { name: "Send" }).click();
}

test.describe("agent chat", () => {
  for (const viewport of [
    { width: 1440, height: 1000 },
    { width: 390, height: 844 },
  ]) {
    test(`keeps the assistant inside the viewport at ${viewport.width}×${viewport.height}`, async ({ page }, testInfo) => {
      await page.setViewportSize(viewport);
      await openChat(page);

      const panel = page.getByRole("dialog");
      await expect(panel).toHaveCSS("position", "fixed");
      // Poll through the Sheet's entrance animation without scrolling it into view.
      await expect.poll(async () => {
        const box = await panel.boundingBox();
        if (!box) return false;
        return box.y >= 0 && box.y <= 1 &&
          box.y + box.height <= viewport.height + 1 &&
          Math.abs(box.x + box.width - viewport.width) <= 1 &&
          (viewport.width >= 1024
            ? box.x > viewport.width / 2 && Math.abs(box.width - 450) <= 1
            : Math.abs(box.x) <= 1 && Math.abs(box.width - viewport.width) <= 1);
      }).toBe(true);
      const box = await panel.boundingBox();
      console.log(`[Assistant layout ${viewport.width}x${viewport.height}] ${JSON.stringify(box)}`);
      await testInfo.attach("assistant-layout", {
        body: JSON.stringify({ viewport, position: await panel.evaluate(el => getComputedStyle(el).position), box }),
        contentType: "application/json",
      });
      await expect(page.getByRole("textbox", { name: /paste a job posting/i })).toBeInViewport();
    });
  }

  test("opens from the header, leaves the page usable, and closes", async ({
    page,
  }) => {
    await openChat(page);

    // Docked, not a takeover: the page behind is still clickable, and the
    // panel survives the navigation because the provider is in the layout.
    await page.getByRole("link", { name: "Tasks" }).click();
    await expect(page).toHaveURL(/\/dashboard\/tasks/);
    await expect(page.getByRole("button", { name: "New conversation" })).toBeVisible();

    await page.getByRole("button", { name: "Close chat" }).click();
    await expect(page.getByRole("button", { name: "New conversation" })).toBeHidden();
    await expect(
      page.getByRole("button", { name: "Open assistant" }),
    ).toBeVisible();
  });

  test("keeps the transcript across navigation and reopening", async ({
    page,
  }) => {
    await page.route("**/api/ai/chat", (route) =>
      route.fulfill({
        headers: SSE_HEADERS,
        body: sse(textTurn("I can add a job for you.")),
      }),
    );

    await openChat(page);
    await send(page, "hello there");
    await expect(page.getByText("I can add a job for you.")).toBeVisible();

    await page.getByRole("link", { name: "Tasks" }).click();
    await expect(page).toHaveURL(/\/dashboard\/tasks/);
    await expect(page.getByText("I can add a job for you.")).toBeVisible();

    await page.getByRole("button", { name: "Close chat" }).click();
    await page.getByRole("button", { name: "Open assistant" }).click();
    await expect(page.getByText("hello there")).toBeVisible();
    await expect(page.getByText("I can add a job for you.")).toBeVisible();
  });

  test("turns an over-threshold paste into a chip instead of a wall of text", async ({
    page,
  }) => {
    await openChat(page);

    const posting = `Staff Platform Engineer at Northwind. ${"Responsibilities include running the payments platform. ".repeat(
      40,
    )}`;
    const box = page.getByRole("textbox", { name: /paste a job posting/i });
    await box.click();
    await box.evaluate((el, text) => {
      const data = new DataTransfer();
      data.setData("text/plain", text);
      el.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        }),
      );
    }, posting);

    await expect(page.getByText(/Pasted posting ·/)).toBeVisible();
    await expect(box).toHaveValue("");
    await page.getByRole("button", { name: "Remove pasted content" }).click();
    await expect(page.getByText(/Pasted posting ·/)).toBeHidden();
  });

  test("renders the approval card and creates nothing when it is cancelled", async ({
    page,
  }) => {
    const jobsBefore = await readProposedJobIds();
    let call = 0;
    await page.route("**/api/ai/chat", async (route) => {
      call += 1;
      if (call === 1) {
        await route.fulfill({ headers: SSE_HEADERS, body: sse(approvalTurn()) });
        return;
      }
      const body = route.request().postDataJSON() as {
        messages: { id: string }[];
      };
      const lastId = body.messages[body.messages.length - 1].id;
      await route.fulfill({
        headers: SSE_HEADERS,
        body: sse(deniedTurn(lastId)),
      });
    });

    await openChat(page);
    await send(page, "add the Northwind role");

    await expect(page.getByText("Needs approval")).toBeVisible();
    await expect(page.getByText(ADD_JOB_INPUT.company)).toBeVisible();
    await expect(page.getByText(ADD_JOB_INPUT.jobTitle)).toBeVisible();
    await expect(page.getByText("$190k – $220k")).toBeVisible();
    await expect(page.getByRole("button", { name: "Confirm" })).toBeVisible();

    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Skip" }).click();

    await expect(page.getByText("Add cancelled")).toBeVisible();
    await expect(page.getByRole("button", { name: "Confirm" })).toBeHidden();

    // Nothing reached the jobs list.
    await page.goto("/dashboard/myjobs");
    await expect(page.getByText(ADD_JOB_INPUT.jobTitle)).toBeHidden();
    expect(await readProposedJobIds()).toEqual(jobsBefore);
  });

  // The chat route is stubbed, so it never reaches the route's onFinish save.
  // Write the same final transcript that save would store, then prove History
  // reloads that row instead of dropping it when a new conversation starts.
  test("restores the selected conversation after a second one is created", async ({
    page,
  }) => {
    // The fixture identity is retained across runs; history markers must not
    // match earlier conversations (including leftovers from a failed run).
    const alphaMarker = uniqueName("Alpha marker");
    const betaMarker = uniqueName("Beta marker");
    const alphaHistory = page.getByRole("button", { name: new RegExp(alphaMarker) });
    const betaHistory = page.getByRole("button", { name: new RegExp(betaMarker) });
    const replies = ["Reply for conversation A.", "Reply for conversation B."];
    let call = 0;
    await page.route("**/api/ai/chat", async (route) => {
      const body = route.request().postDataJSON() as {
        conversationId?: string;
        messages?: { id: string; role: string; parts: { type: string; text?: string }[] }[];
      };
      const reply = replies[Math.min(call, replies.length - 1)];
      call += 1;
      if (body.conversationId) {
        await persistStubbedTranscript(body.conversationId, [
          ...(body.messages ?? []),
          {
            id: `asst-${call}`,
            role: "assistant",
            parts: [{ type: "text", text: reply }],
          },
        ]);
      }
      await route.fulfill({
        headers: SSE_HEADERS,
        body: sse(textTurn(reply)),
      });
    });

    await openChat(page);
    await send(page, alphaMarker);
    await expect(page.getByText("Reply for conversation A.")).toBeVisible();

    await page.getByRole("button", { name: "New conversation" }).click();
    await expect(page.getByText("Start a job-search conversation with Vocatrya")).toBeVisible();
    await page.getByRole("button", { name: "History", exact: true }).click();
    await expect(alphaHistory).toBeVisible();
    await page.getByRole("button", { name: "Close", exact: true }).click();

    await send(page, betaMarker);
    await expect(page.getByText("Reply for conversation B.")).toBeVisible();

    await page.getByRole("button", { name: "History", exact: true }).click();
    await expect(alphaHistory).toBeVisible();
    await expect(betaHistory).toBeVisible();
    await alphaHistory.click();

    await expect(page.getByText(alphaMarker)).toBeVisible();
    await expect(page.getByText("Reply for conversation A.")).toBeVisible();
    await expect(page.getByText("Reply for conversation B.")).toBeHidden();
    await expect(page.getByText(betaMarker)).toBeHidden();

    await page.getByRole("button", { name: "History", exact: true }).click();
    await betaHistory.click();
    await expect(page.getByText(betaMarker)).toBeVisible();
    await expect(page.getByText("Reply for conversation B.")).toBeVisible();
    await expect(page.getByText("Reply for conversation A.")).toBeHidden();
    await expect(page.getByText(alphaMarker)).toBeHidden();
  });
});

async function persistStubbedTranscript(
  conversationId: string,
  messages: unknown[],
) {
  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient();
  try {
    await prisma.chatConversation.update({
      where: { id: conversationId },
      data: { messages: JSON.stringify(messages) },
    });
  } finally {
    await prisma.$disconnect();
  }
}

async function readProposedJobIds() {
  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient();
  try {
    return await prisma.job.findMany({
      where: {
        User: { email: E2E_TEST_USER.email },
        JobTitle: { label: ADD_JOB_INPUT.jobTitle },
        Company: { label: ADD_JOB_INPUT.company },
      },
      select: { id: true },
      orderBy: { id: "asc" },
    });
  } finally {
    await prisma.$disconnect();
  }
}
