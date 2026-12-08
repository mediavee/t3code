import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { STANDING_INSTRUCTIONS_MAX_LENGTH } from "@t3tools/contracts/settings";
import { useStandingInstructionsDraft } from "./useStandingInstructionsDraft";

let draft: ReturnType<typeof useStandingInstructionsDraft> | undefined;

function Probe(props: { readonly value: string | null }) {
  const current = useStandingInstructionsDraft({ value: props.value, onChange });
  useLayoutEffect(() => {
    draft = current;
  });
  return null;
}

let root: Root;
const onChange = vi.fn();

function render(value: string | null = "Ask first.") {
  act(() => root.render(<Probe value={value} />));
}

// Android Back hides the keyboard without ending editing; leaving then only unmounts.
function leaveScreen() {
  act(() => root.unmount());
  root = createRoot(document.createElement("div"));
}

function field() {
  if (!draft) throw new Error("Standing instructions draft not rendered");
  return draft;
}

const type = (text: string) => act(() => field().edit(text));
const endEditing = () => act(() => field().save());

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.createElement("div"));
  draft = undefined;
  onChange.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
});

describe("StandingInstructionsSettings", () => {
  it("saves trimmed instructions when editing ends, within the server's bound", () => {
    render();
    type(" Merge when green.\n");
    endEditing();
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ standingInstructions: "Merge when green." });

    onChange.mockClear();
    render("Merge when green.");
    type("a".repeat(STANDING_INSTRUCTIONS_MAX_LENGTH + 10));
    endEditing();
    expect(onChange.mock.calls[0]?.[0].standingInstructions).toHaveLength(
      STANDING_INSTRUCTIONS_MAX_LENGTH,
    );
  });

  it("saves a draft when the screen closes before editing ends", () => {
    render();
    type("Merge when green.");
    leaveScreen();

    expect(onChange).toHaveBeenCalledExactlyOnceWith({ standingInstructions: "Merge when green." });
  });

  it("saves nothing for an unchanged draft and any draft over mixed values", () => {
    render();
    type(" Ask first. ");
    endEditing();
    expect(onChange).not.toHaveBeenCalled();

    render(null);
    type("");
    leaveScreen();
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ standingInstructions: "" });
  });

  it("still saves a draft when the section re-renders with the same saved value", () => {
    render();
    type("Merge when green.");
    render("Ask first.");
    leaveScreen();

    expect(onChange).toHaveBeenCalledExactlyOnceWith({ standingInstructions: "Merge when green." });
  });

  it("drops a draft once a newer saved value replaces the field", () => {
    render();
    type("Old draft.");
    render("Saved elsewhere.");
    leaveScreen();

    expect(onChange).not.toHaveBeenCalled();
  });

  it("drops a draft when the saved value changes and changes back", () => {
    render();
    type("Old draft.");
    render("Saved elsewhere.");
    render("Ask first.");
    leaveScreen();

    expect(onChange).not.toHaveBeenCalled();
  });

  it("retries a save that did not land and writes a saved one once", () => {
    render();
    type("Merge when green.");
    endEditing();
    // The write failed, so the saved value is still the old one.
    endEditing();
    leaveScreen();
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenLastCalledWith({ standingInstructions: "Merge when green." });

    onChange.mockClear();
    render();
    type("Merge when green.");
    endEditing();
    render("Merge when green.");
    leaveScreen();
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ standingInstructions: "Merge when green." });
  });
});
