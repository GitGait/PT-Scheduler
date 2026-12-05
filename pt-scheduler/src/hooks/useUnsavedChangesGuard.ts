import { useCallback, useEffect, useRef } from "react";

export const DISCARD_CHANGES_MESSAGE = "Discard your changes?";

const MARKER_KEY = "ptFormGuard";

// history.back() calls made by a guard's own cleanup. Their popstate must not
// be read as the user pressing Back. Module-level so a StrictMode re-mount (or
// a second guard) doesn't mistake the first one's pop for a real Back.
let pendingSelfPops = 0;
// A self-pop's popstate arrives right away; past this, stop waiting for it so
// a lost event can't swallow the user's next real Back.
let selfPopDeadline = 0;
const SELF_POP_WINDOW_MS = 1000;

// Open guards, newest last. One shared popstate listener hands a real Back to
// the newest guard only, and always consumes self-pops, even with no guard open.
const backHandlers: Array<() => void> = [];
let listenerInstalled = false;

function installPopStateListener(): void {
    if (listenerInstalled || typeof window === "undefined") return;
    listenerInstalled = true;
    window.addEventListener("popstate", () => {
        if (pendingSelfPops > 0) {
            if (Date.now() <= selfPopDeadline) {
                pendingSelfPops -= 1;
                return;
            }
            pendingSelfPops = 0;
        }
        backHandlers[backHandlers.length - 1]?.();
    });
}

function isMarkerEntry(): boolean {
    const state: unknown = window.history.state;
    return typeof state === "object" && state !== null && MARKER_KEY in state;
}

function pushMarker(): void {
    const state: unknown = window.history.state;
    // Keep the router's own state (key/idx/usr) so React Router reads this
    // entry as the same location.
    const base = typeof state === "object" && state !== null ? state : {};
    window.history.pushState({ ...base, [MARKER_KEY]: true }, "");
}

interface UnsavedChangesGuardOptions {
    /** The form is showing. */
    open: boolean;
    /** The form holds edits that haven't been saved. */
    isDirty: boolean;
    /** Close the form without saving. */
    onDiscard: () => void;
    message?: string;
}

/**
 * Keep a form's edits from vanishing on a stray backdrop tap or the phone's
 * Back button.
 *
 * - `requestClose()` is for backdrop/X/Cancel/Escape: it asks first when dirty.
 * - While open, a same-URL history entry is pushed, so Back closes the form
 *   (asking first when dirty) instead of leaving the page.
 * - Reload/tab close shows the browser's leave-page prompt when dirty.
 *
 * Closing any other way (Save) needs nothing extra: when `open` goes false the
 * pushed entry is removed again.
 */
export function useUnsavedChangesGuard({
    open,
    isDirty,
    onDiscard,
    message = DISCARD_CHANGES_MESSAGE,
}: UnsavedChangesGuardOptions): { requestClose: () => void } {
    const dirtyRef = useRef(isDirty);
    const onDiscardRef = useRef(onDiscard);
    const messageRef = useRef(message);
    useEffect(() => {
        dirtyRef.current = isDirty;
        onDiscardRef.current = onDiscard;
        messageRef.current = message;
    });

    useEffect(() => {
        if (!open) return;
        pushMarker();
        let markerPushed = true;

        const handleBack = () => {
            if (!markerPushed) return;
            // Back has already removed the marker entry.
            markerPushed = false;
            if (dirtyRef.current && !window.confirm(messageRef.current)) {
                pushMarker();
                markerPushed = true;
                return;
            }
            onDiscardRef.current();
        };

        installPopStateListener();
        backHandlers.push(handleBack);
        return () => {
            const index = backHandlers.lastIndexOf(handleBack);
            if (index >= 0) backHandlers.splice(index, 1);
            // Only step back over our own entry. If the app navigated
            // elsewhere while the form was open, the marker isn't on top and
            // going back would undo that navigation.
            if (markerPushed && isMarkerEntry()) {
                // Expired ones never arrived; don't let them pile up.
                if (Date.now() > selfPopDeadline) pendingSelfPops = 0;
                pendingSelfPops += 1;
                selfPopDeadline = Date.now() + SELF_POP_WINDOW_MS;
                window.history.back();
            }
        };
    }, [open]);

    useEffect(() => {
        if (!open || !isDirty) return;
        const handleBeforeUnload = (event: BeforeUnloadEvent) => {
            event.preventDefault();
            // Older browsers need returnValue set to show the prompt.
            event.returnValue = "";
        };
        window.addEventListener("beforeunload", handleBeforeUnload);
        return () => window.removeEventListener("beforeunload", handleBeforeUnload);
    }, [open, isDirty]);

    const requestClose = useCallback(() => {
        if (dirtyRef.current && !window.confirm(messageRef.current)) return;
        onDiscardRef.current();
    }, []);

    return { requestClose };
}
