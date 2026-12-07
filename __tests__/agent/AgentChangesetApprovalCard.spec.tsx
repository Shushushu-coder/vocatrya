import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AgentChangesetApprovalCard } from "@/components/agent/AgentChangesetApprovalCard";

const approvalPart = (toolName: string, toolCallId: string, approvalId: string, input: Record<string, unknown>) =>
  ({
    type: `tool-${toolName}`,
    toolCallId,
    state: "approval-requested",
    approval: { id: approvalId },
    input,
  }) as any;

const parts = [
  approvalPart("add_job", "c1", "ap1", { company: "Acme", jobTitle: "Engineer" }),
  approvalPart("task_write", "c2", "ap2", { action: "create", title: "Follow up" }),
];

describe("AgentChangesetApprovalCard", () => {
  it("renders multiple pending writes and submits checked items plus unchecked rejections together", async () => {
    const onRespondBatch = vi.fn();
    render(<AgentChangesetApprovalCard parts={parts} onRespondBatch={onRespondBatch} />);
    expect(screen.getByTestId("agent-changeset-approval")).toBeInTheDocument();
    expect(screen.getByText("2 changes need approval")).toBeInTheDocument();
    expect(screen.getByText("Acme")).toBeInTheDocument();

    await userEvent.click(screen.getAllByRole("checkbox")[0]);
    await userEvent.click(screen.getByRole("button", { name: "Confirm selected (1)" }));

    expect(onRespondBatch).toHaveBeenCalledWith([
      { id: "ap1", approved: true },
      { id: "ap2", approved: false },
    ]);
  });

  it("passes a valid edited JSON payload only for the edited selected item", async () => {
    const onRespondBatch = vi.fn();
    render(<AgentChangesetApprovalCard parts={parts} onRespondBatch={onRespondBatch} />);
    await userEvent.click(screen.getAllByRole("button", { name: "Adjust parameters" })[0]);
    const editor = screen.getByRole("textbox", { name: "Adjust parameters" });
    await userEvent.clear(editor);
    await userEvent.type(editor, '{{"company":"Edited Co","jobTitle":"Engineer"}');
    await userEvent.click(screen.getAllByRole("checkbox")[0]);
    await userEvent.click(screen.getByRole("button", { name: "Confirm selected (1)" }));

    expect(onRespondBatch).toHaveBeenCalledWith([
      { id: "ap1", approved: true, editedInput: { company: "Edited Co", jobTitle: "Engineer" } },
      { id: "ap2", approved: false },
    ]);
  });

  it("rejects every item with one shared reason", async () => {
    const onRespondBatch = vi.fn();
    render(<AgentChangesetApprovalCard parts={parts} onRespondBatch={onRespondBatch} />);
    await userEvent.click(screen.getByRole("button", { name: "Reject all" }));
    await userEvent.type(screen.getByRole("textbox"), "not relevant");
    await userEvent.click(screen.getByRole("button", { name: "Send rejection" }));

    expect(onRespondBatch).toHaveBeenCalledWith([
      { id: "ap1", approved: false, reason: "not relevant" },
      { id: "ap2", approved: false, reason: "not relevant" },
    ]);
  });

  it("keeps a single pending approval on the compact card path", () => {
    const { container } = render(<AgentChangesetApprovalCard parts={[parts[0]]} onRespondBatch={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("keeps the parameter editor outside <label> and attributes invalid JSON errors to the failing item", async () => {
    const onRespondBatch = vi.fn();
    render(<AgentChangesetApprovalCard parts={parts} onRespondBatch={onRespondBatch} />);
    const editButtons = screen.getAllByRole("button", { name: "Adjust parameters" });
    expect(editButtons[0].closest("label")).toBeNull();
    await userEvent.click(editButtons[1]);
    const editor = screen.getByRole("textbox", { name: "Adjust parameters" });
    expect(editor.closest("label")).toBeNull();
    await userEvent.clear(editor);
    await userEvent.type(editor, "not json");
    await userEvent.click(screen.getAllByRole("checkbox")[0]);
    await userEvent.click(screen.getAllByRole("checkbox")[1]);
    await userEvent.click(screen.getByRole("button", { name: "Confirm selected (2)" }));

    expect(onRespondBatch).not.toHaveBeenCalled();
    expect(screen.getByText("Parameters must be a valid JSON object.")).toBeInTheDocument();
  });
});
