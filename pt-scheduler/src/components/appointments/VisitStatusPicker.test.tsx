import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { VisitStatusPicker, VisitStatusTag } from "./VisitStatusPicker";

afterEach(() => cleanup());

describe("VisitStatusPicker", () => {
    it("marks the current status and reports a new one", () => {
        const onChange = vi.fn();
        render(<VisitStatusPicker status="scheduled" onChange={onChange} />);

        expect(screen.getByRole("button", { name: /Scheduled/ })).toHaveAttribute("aria-pressed", "true");
        fireEvent.click(screen.getByRole("button", { name: /Done/ }));
        fireEvent.click(screen.getByRole("button", { name: /No-show/ }));

        expect(onChange.mock.calls).toEqual([["completed"], ["no-show"]]);
    });

    it("ignores a tap on the status the visit already has", () => {
        const onChange = vi.fn();
        render(<VisitStatusPicker status="cancelled" onChange={onChange} />);

        fireEvent.click(screen.getByRole("button", { name: /Cancelled/ }));

        expect(onChange).not.toHaveBeenCalled();
    });
});

describe("VisitStatusTag", () => {
    it("labels cancelled and no-show visits, and shows nothing for scheduled", () => {
        const { container, rerender } = render(<VisitStatusTag status="scheduled" />);
        expect(container).toBeEmptyDOMElement();

        rerender(<VisitStatusTag status="cancelled" />);
        expect(screen.getByText("Cancelled")).toBeInTheDocument();

        rerender(<VisitStatusTag status="no-show" />);
        expect(screen.getByText("No-show")).toBeInTheDocument();
    });
});
