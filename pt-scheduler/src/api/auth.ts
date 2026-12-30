/**
 * Google Identity Services (GIS) authentication module.
 * Uses OAuth 2.0 authorization code flow with server-side refresh tokens
 * for persistent sessions that survive browser restarts and token expiry.
 */

const SCOPES = [
    "https://www.googleapis.com/auth/spreadsheets",
    "https://www.googleapis.com/auth/calendar",
].join(" ");

const TOKEN_STORAGE_KEY = "ptScheduler.googleAuthToken";
// Set when the user signs out or the server says the session is gone, so the
// background restore stops asking. Cleared by any successful sign-in.
const SESSION_ENDED_KEY = "ptScheduler.googleSessionEnded";
const GIS_SCRIPT_SRC = "https://accounts.google.com/gsi/client";
// How long to wait before trying again when a refresh fails for a reason
// other than the server rejecting it (no signal, timeout, server error).
const REFRESH_RETRY_MS = 60_000;

export const AUTH_STATE_CHANGED_EVENT = "pt-scheduler:auth-state-changed";

/** The server rejected the refresh: the user really has to sign in again. */
export class AuthRejectedError extends Error {
    constructor(message = "Google session expired") {
        super(message);
        this.name = "AuthRejectedError";
    }
}

function markSessionEnded(ended: boolean): void {
    if (typeof window === "undefined") return;
    if (ended) {
        window.localStorage.setItem(SESSION_ENDED_KEY, "1");
    } else {
        window.localStorage.removeItem(SESSION_ENDED_KEY);
    }
}

/**
 * True unless the user signed out or the server rejected the session. While
 * true, a failed restore (offline, timeout) is worth trying again later.
 */
export function canRestoreSession(): boolean {
    if (typeof window === "undefined") return false;
    return window.localStorage.getItem(SESSION_ENDED_KEY) !== "1";
}

/**
 * Load Google's sign-in script again. The copy in index.html never loads if
 * the app was opened with no signal, and the browser won't retry it.
 */
export function reloadGoogleIdentityScript(): void {
    if (typeof document === "undefined" || window.google?.accounts?.oauth2) return;
    document
        .querySelectorAll<HTMLScriptElement>(`script[src="${GIS_SCRIPT_SRC}"]`)
        .forEach((el) => el.remove());
    const script = document.createElement("script");
    script.src = GIS_SCRIPT_SRC;
    script.async = true;
    document.head.appendChild(script);
}

interface GoogleCodeClient {
    requestCode: () => void;
}

// Access token stored in memory and mirrored in localStorage (persists across tabs/restarts)
let accessToken: string | null = null;
let codeClient: GoogleCodeClient | null = null;
let tokenExpiresAt: number = 0;
let refreshTimerId: ReturnType<typeof setTimeout> | null = null;

// Pending sign-in promise handlers (resolved by the GIS code callback)
let pendingResolve: ((token: string) => void) | null = null;
let pendingReject: ((err: Error) => void) | null = null;
let pendingPromise: Promise<string> | null = null;

interface CodeResponse {
    code: string;
    scope: string;
    error?: string;
    error_description?: string;
}

interface ServerTokenResponse {
    access_token: string;
    expires_in: number;
    persistent?: boolean;
    error?: string;
}

interface StoredToken {
    accessToken: string;
    tokenExpiresAt: number;
}

function persistToken(): void {
    if (typeof window === "undefined") return;

    if (!accessToken || tokenExpiresAt <= 0) {
        window.localStorage.removeItem(TOKEN_STORAGE_KEY);
        return;
    }

    const payload: StoredToken = { accessToken, tokenExpiresAt };
    window.localStorage.setItem(TOKEN_STORAGE_KEY, JSON.stringify(payload));
}

function restoreTokenFromStorage(): void {
    if (typeof window === "undefined") return;

    const raw = window.localStorage.getItem(TOKEN_STORAGE_KEY);
    if (!raw) return;

    try {
        const parsed = JSON.parse(raw) as Partial<StoredToken>;
        if (
            typeof parsed.accessToken === "string" &&
            typeof parsed.tokenExpiresAt === "number" &&
            parsed.tokenExpiresAt > Date.now()
        ) {
            accessToken = parsed.accessToken;
            tokenExpiresAt = parsed.tokenExpiresAt;
            return;
        }
    } catch {
        // ignore and clear invalid data below
    }

    window.localStorage.removeItem(TOKEN_STORAGE_KEY);
}

function setToken(token: string, expiresInSeconds: number): void {
    accessToken = token;
    tokenExpiresAt = Date.now() + expiresInSeconds * 1000;
    persistToken();
    markSessionEnded(false);
    scheduleTokenRefresh(expiresInSeconds);
}

function clearToken(): void {
    if (refreshTimerId !== null) {
        clearTimeout(refreshTimerId);
        refreshTimerId = null;
    }
    accessToken = null;
    tokenExpiresAt = 0;
    persistToken();
}

function scheduleTokenRefresh(expiresInSeconds: number): void {
    // Refresh 5 minutes before expiry
    const delayMs = (expiresInSeconds - 300) * 1000;
    if (delayMs <= 0) {
        if (refreshTimerId !== null) {
            clearTimeout(refreshTimerId);
            refreshTimerId = null;
        }
        return;
    }

    console.log(`[Auth] Scheduling token refresh in ${Math.round(delayMs / 1000)}s`);
    scheduleRefreshAttempt(delayMs);
}

function scheduleRefreshAttempt(delayMs: number): void {
    if (refreshTimerId !== null) {
        clearTimeout(refreshTimerId);
    }
    refreshTimerId = setTimeout(async () => {
        refreshTimerId = null;
        try {
            await refreshViaServer();
            // Success — setToken schedules the next refresh
        } catch (err) {
            if (err instanceof AuthRejectedError) {
                console.warn("[Auth] Google session ended; sign-in needed");
                clearToken();
                window.dispatchEvent(new Event(AUTH_STATE_CHANGED_EVENT));
                return;
            }
            // No signal or a server hiccup: keep the current token (it is
            // still good for a few minutes) and try again shortly.
            console.warn("[Auth] Token refresh failed, will retry");
            if (accessToken) {
                scheduleRefreshAttempt(REFRESH_RETRY_MS);
            }
        }
    }, delayMs);
}

/**
 * Exchange refresh token cookie for a new access token via the server.
 */
function refreshViaServer(): Promise<string> {
    // Callers at the same moment share one request.
    refreshInFlight ??= requestRefresh().finally(() => {
        refreshInFlight = null;
    });
    return refreshInFlight;
}

let refreshInFlight: Promise<string> | null = null;

async function requestRefresh(): Promise<string> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    let resp: Response;
    try {
        resp = await fetch("/api/auth/refresh", {
            method: "POST",
            credentials: "include",
            signal: controller.signal,
        });
    } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
            throw new Error("Auth refresh timed out after 15s");
        }
        throw err;
    } finally {
        clearTimeout(timeout);
    }

    if (resp.status === 401) {
        // No refresh cookie, or Google revoked it. Retrying won't help.
        markSessionEnded(true);
        throw new AuthRejectedError();
    }

    if (!resp.ok) {
        throw new Error(`Refresh failed (${resp.status})`);
    }

    const data: ServerTokenResponse = await resp.json();
    if (!data.access_token || !data.expires_in) {
        throw new Error("Invalid refresh response");
    }

    setToken(data.access_token, data.expires_in);
    return data.access_token;
}

// Restore token from localStorage on module load
restoreTokenFromStorage();

// If a valid token was restored, schedule its refresh
if (accessToken && tokenExpiresAt > Date.now()) {
    const remainingSeconds = Math.floor((tokenExpiresAt - Date.now()) / 1000);
    scheduleTokenRefresh(remainingSeconds);
}

/**
 * Initialize the Google OAuth code client.
 * Must be called after GIS script loads.
 */
export function initAuth(clientId: string): Promise<void> {
    if (codeClient) return Promise.resolve(); // Already initialized

    return new Promise((resolve, reject) => {
        if (!window.google?.accounts?.oauth2) {
            reject(new Error("Google Identity Services not loaded"));
            return;
        }

        try {
            codeClient = window.google.accounts.oauth2.initCodeClient({
                client_id: clientId,
                scope: SCOPES,
                ux_mode: "popup",
                callback: async (response: CodeResponse) => {
                    if (import.meta.env.DEV) console.log("[Auth] Code callback fired", response.error || "OK");
                    if (response.error) {
                        console.error("[Auth] Code response error:", response.error, response.error_description);
                        pendingReject?.(
                            new Error(response.error_description || response.error)
                        );
                        pendingResolve = null;
                        pendingReject = null;
                        pendingPromise = null;
                        return;
                    }

                    try {
                        console.log("[Auth] Exchanging code with server...");
                        const exchangeController = new AbortController();
                        const exchangeTimeout = setTimeout(() => exchangeController.abort(), 15_000);
                        let resp: Response;
                        try {
                            resp = await fetch("/api/auth/exchange", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                credentials: "include",
                                body: JSON.stringify({ code: response.code }),
                                signal: exchangeController.signal,
                            });
                        } catch (fetchErr) {
                            if (fetchErr instanceof Error && fetchErr.name === "AbortError") {
                                throw new Error("Token exchange timed out after 15s");
                            }
                            throw fetchErr;
                        } finally {
                            clearTimeout(exchangeTimeout);
                        }
                        console.log("[Auth] Exchange response:", resp.status, resp.statusText);

                        if (!resp.ok) {
                            const err = await resp
                                .json()
                                .catch(() => ({ error: "Token exchange failed" }));
                            console.error("[Auth] Exchange failed:", err);
                            throw new Error(
                                (err as { error?: string }).error || "Token exchange failed"
                            );
                        }

                        const data: ServerTokenResponse = await resp.json();
                        console.log("[Auth] Exchange succeeded, persistent:", data.persistent);
                        setToken(data.access_token, data.expires_in);
                        if (data.persistent === false) {
                            console.warn("[Auth] No refresh token received — sign-in won't persist. Revoke app at myaccount.google.com/permissions and re-sign-in.");
                        }
                        window.dispatchEvent(new Event(AUTH_STATE_CHANGED_EVENT));
                        pendingResolve?.(data.access_token);
                    } catch (err) {
                        console.error("[Auth] Sign-in error:", err);
                        pendingReject?.(
                            err instanceof Error ? err : new Error("Token exchange failed")
                        );
                    }

                    pendingResolve = null;
                    pendingReject = null;
                    pendingPromise = null;
                },
                error_callback: (error: { type: string }) => {
                    pendingReject?.(new Error(error.type || "Sign-in cancelled"));
                    pendingResolve = null;
                    pendingReject = null;
                    pendingPromise = null;
                },
            });
            resolve();
        } catch (err) {
            reject(err);
        }
    });
}

/**
 * Request an access token from the user.
 * Opens Google sign-in popup.
 */
export function signIn(): Promise<string> {
    if (pendingPromise) {
        return pendingPromise;
    }

    pendingPromise = new Promise((resolve, reject) => {
        if (!codeClient) {
            reject(new Error("Auth not initialized"));
            return;
        }

        pendingResolve = resolve;
        pendingReject = reject;
        codeClient.requestCode();
    });
    return pendingPromise;
}

/**
 * Attempt to restore sign-in using the server-side refresh token.
 * Returns true if a valid token was restored.
 */
export async function tryRestoreSignIn(): Promise<boolean> {
    // Valid token already in memory (from localStorage)
    if (accessToken && Date.now() < tokenExpiresAt - 60000) {
        return true;
    }

    // Try server-side refresh (httpOnly cookie)
    try {
        await refreshViaServer();
        return true;
    } catch {
        return false;
    }
}

/**
 * Sign out and clear the access token + server refresh token.
 */
export function signOut(): void {
    clearToken();
    markSessionEnded(true);
    window.dispatchEvent(new Event(AUTH_STATE_CHANGED_EVENT));

    // Clear the server-side refresh token cookie
    fetch("/api/auth/refresh", {
        method: "DELETE",
        credentials: "include",
    }).catch(() => {
        // Best effort — cookie will eventually expire
    });
}

/**
 * Get the current access token, refreshing if needed.
 */
export async function getAccessToken(): Promise<string | null> {
    // If token is still valid, return it
    if (accessToken && Date.now() < tokenExpiresAt - 60000) {
        return accessToken;
    }

    if (accessToken && Date.now() >= tokenExpiresAt) {
        clearToken();
    }

    // Try a server-side refresh using the httpOnly cookie
    try {
        return await refreshViaServer();
    } catch {
        return null;
    }
}

/**
 * Headers for this app's own /api endpoints, which only answer signed-in users.
 */
export async function getApiHeaders(): Promise<Record<string, string>> {
    const token = isSignedIn() || canRestoreSession() ? await getAccessToken() : null;
    if (!token) {
        throw new Error("Sign in to Google to use this feature");
    }
    return { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
}

/**
 * Check if the user is signed in.
 */
export function isSignedIn(): boolean {
    if (accessToken && Date.now() >= tokenExpiresAt) {
        clearToken();
        return false;
    }
    return !!accessToken && Date.now() < tokenExpiresAt;
}

/**
 * Add type declarations for Google Identity Services (Code Client).
 */
declare global {
    interface Window {
        google?: {
            accounts: {
                oauth2: {
                    initCodeClient: (config: {
                        client_id: string;
                        scope: string;
                        ux_mode: string;
                        callback: (response: CodeResponse) => void;
                        error_callback?: (error: { type: string }) => void;
                    }) => { requestCode: () => void };
                    revoke: (token: string, callback: () => void) => void;
                };
            };
        };
    }
}
