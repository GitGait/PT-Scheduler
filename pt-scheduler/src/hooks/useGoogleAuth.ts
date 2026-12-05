import { useEffect } from "react";
import {
    initAuth,
    isSignedIn,
    tryRestoreSignIn,
    canRestoreSession,
    reloadGoogleIdentityScript,
    AUTH_STATE_CHANGED_EVENT,
} from "../api/auth";
import { env } from "../utils/env";

// While signed out but with a session worth restoring, check this often.
const RESTORE_CHECK_MS = 60_000;
// Google's script gets this many 300ms tries before it is loaded again.
const GIS_WAIT_ATTEMPTS = 20;

/**
 * App-level hook that keeps Google sign-in working on a phone with patchy
 * signal. It restores the saved session as soon as possible (that doesn't
 * need Google's script), loads the script again if it failed to load
 * offline, and keeps trying both whenever the signal comes back.
 * Call once in the App component so auth works on every page.
 */
export function useGoogleAuth(): void {
    useEffect(() => {
        const clientId = env.googleClientId;
        if (!clientId) return;

        let cancelled = false;
        let restoring = false;
        let initializing = false;

        const restoreSession = async () => {
            if (cancelled || restoring || isSignedIn() || !canRestoreSession() || !navigator.onLine) {
                return;
            }
            restoring = true;
            try {
                const restored = await tryRestoreSignIn();
                if (restored && !cancelled) {
                    window.dispatchEvent(new Event(AUTH_STATE_CHANGED_EVENT));
                }
            } finally {
                restoring = false;
            }
        };

        // Sets up the sign-in button. Only needed to sign in by hand;
        // restoring a saved session works without it.
        const initGoogle = async () => {
            if (cancelled || initializing) return;
            initializing = true;
            try {
                for (let round = 0; round < 2; round++) {
                    for (let attempt = 0; attempt < GIS_WAIT_ATTEMPTS; attempt++) {
                        if (cancelled) return;
                        try {
                            await initAuth(clientId);
                            window.dispatchEvent(new Event(AUTH_STATE_CHANGED_EVENT));
                            return;
                        } catch (err) {
                            const message = err instanceof Error ? err.message : "";
                            if (!message.includes("Google Identity Services not loaded")) return;
                            await new Promise((r) => setTimeout(r, 300));
                        }
                    }
                    // Still missing: the first load probably failed offline.
                    if (!navigator.onLine) return;
                    reloadGoogleIdentityScript();
                }
            } finally {
                initializing = false;
            }
        };

        const handleOnline = () => {
            void restoreSession();
            void initGoogle();
        };

        void restoreSession();
        void initGoogle();

        window.addEventListener("online", handleOnline);
        const intervalId = window.setInterval(() => {
            void restoreSession();
        }, RESTORE_CHECK_MS);

        return () => {
            cancelled = true;
            window.removeEventListener("online", handleOnline);
            window.clearInterval(intervalId);
        };
    }, []);
}
