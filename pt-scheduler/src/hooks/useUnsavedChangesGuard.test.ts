import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useUnsavedChangesGuard } from "./useUnsavedChangesGuard";

function pressBack() {
    act(() => {
        window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }));
    });
}

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

// A previous test's unmount steps back over its own entry; let that window
// lapse so this test's simulated Back reads as a real one.
function skipPastSelfPops() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 5000);
}

describe("useUnsavedChangesGuard", () => {
    it("closes without asking when nothing changed", () => {
        const confirmSpy = vi.spyOn(window, "confirm");
        const onDiscard = vi.fn();
        const { result } = renderHook(() =>
            useUnsavedChangesGuard({ open: true, isDirty: false, onDiscard })
        );

        act(() => result.current.requestClose());

        expect(confirmSpy).not.toHaveBeenCalled();
        expect(onDiscard).toHaveBeenCalledTimes(1);
    });

    it("keeps the form open when the user declines to discard", () => {
        vi.spyOn(window, "confirm").mockReturnValue(false);
        const onDiscard = vi.fn();
        const { result } = renderHook(() =>
            useUnsavedChangesGuard({ open: true, isDirty: true, onDiscard })
        );

        act(() => result.current.requestClose());

        expect(onDiscard).not.toHaveBeenCalled();
    });

    it("discards when the user agrees", () => {
        vi.spyOn(window, "confirm").mockReturnValue(true);
        const onDiscard = vi.fn();
        const { result } = renderHook(() =>
            useUnsavedChangesGuard({ open: true, isDirty: true, onDiscard })
        );

        act(() => result.current.requestClose());

        expect(onDiscard).toHaveBeenCalledTimes(1);
    });

    it("pushes a history entry while open so Back closes the form", () => {
        const pushSpy = vi.spyOn(window.history, "pushState");
        const onDiscard = vi.fn();
        renderHook(() => useUnsavedChangesGuard({ open: true, isDirty: false, onDiscard }));

        expect(pushSpy).toHaveBeenCalledTimes(1);
        skipPastSelfPops();
        pressBack();
        expect(onDiscard).toHaveBeenCalledTimes(1);
    });

    it("stays open on Back when dirty and declined, and re-arms Back", () => {
        vi.spyOn(window, "confirm").mockReturnValue(false);
        const pushSpy = vi.spyOn(window.history, "pushState");
        const onDiscard = vi.fn();
        renderHook(() => useUnsavedChangesGuard({ open: true, isDirty: true, onDiscard }));

        skipPastSelfPops();
        pressBack();

        expect(onDiscard).not.toHaveBeenCalled();
        // Initial marker + the re-pushed one.
        expect(pushSpy).toHaveBeenCalledTimes(2);
    });

    it("does nothing while closed", () => {
        const pushSpy = vi.spyOn(window.history, "pushState");
        const onDiscard = vi.fn();
        renderHook(() => useUnsavedChangesGuard({ open: false, isDirty: true, onDiscard }));

        pressBack();

        expect(pushSpy).not.toHaveBeenCalled();
        expect(onDiscard).not.toHaveBeenCalled();
    });

    it("warns on reload only when dirty", () => {
        const { rerender } = renderHook(
            ({ dirty }) => useUnsavedChangesGuard({ open: true, isDirty: dirty, onDiscard: vi.fn() }),
            { initialProps: { dirty: false } }
        );
        const clean = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(clean);
        expect(clean.defaultPrevented).toBe(false);

        rerender({ dirty: true });
        const dirty = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(dirty);
        expect(dirty.defaultPrevented).toBe(true);
    });

    it("ignores the popstate from its own cleanup", () => {
        const onDiscardFirst = vi.fn();
        const onDiscardSecond = vi.fn();
        const first = renderHook(() =>
            useUnsavedChangesGuard({ open: true, isDirty: false, onDiscard: onDiscardFirst })
        );
        skipPastSelfPops();
        first.unmount(); // steps back over its marker
        renderHook(() => useUnsavedChangesGuard({ open: true, isDirty: false, onDiscard: onDiscardSecond }));

        pressBack(); // the first guard's own pop arriving late
        expect(onDiscardSecond).not.toHaveBeenCalled();
        pressBack(); // a real Back
        expect(onDiscardSecond).toHaveBeenCalledTimes(1);
        expect(onDiscardFirst).not.toHaveBeenCalled();
    });
});
