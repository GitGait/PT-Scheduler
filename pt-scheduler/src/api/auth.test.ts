import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type AuthModule = typeof import("./auth");

const fetchMock = vi.fn<typeof fetch>();

function tokenResponse(): Response {
    return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
    });
}

async function loadAuth(): Promise<AuthModule> {
    vi.resetModules();
    return import("./auth");
}

describe("auth session recovery", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        localStorage.clear();
        fetchMock.mockReset();
        vi.stubGlobal("fetch", fetchMock);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it("keeps the user signed in when a refresh fails for lack of signal, then retries", async () => {
        const auth = await loadAuth();
        fetchMock.mockResolvedValueOnce(tokenResponse());
        expect(await auth.tryRestoreSignIn()).toBe(true);

        // The scheduled refresh (5 minutes before expiry) hits no signal.
        fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
        await vi.advanceTimersByTimeAsync(3300 * 1000);
        expect(auth.isSignedIn()).toBe(true);
        expect(auth.canRestoreSession()).toBe(true);

        // A minute later the signal is back and the retry succeeds.
        fetchMock.mockResolvedValueOnce(tokenResponse());
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchMock).toHaveBeenCalledTimes(3);
        expect(auth.isSignedIn()).toBe(true);
    });

    it("signs out and stops trying when the server rejects the session", async () => {
        const auth = await loadAuth();
        fetchMock.mockResolvedValueOnce(tokenResponse());
        await auth.tryRestoreSignIn();

        fetchMock.mockResolvedValueOnce(new Response("{}", { status: 401 }));
        await vi.advanceTimersByTimeAsync(3300 * 1000);

        expect(auth.isSignedIn()).toBe(false);
        expect(auth.canRestoreSession()).toBe(false);
    });

    it("stops background restores after sign-out until the next sign-in", async () => {
        const auth = await loadAuth();
        fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
        auth.signOut();
        expect(auth.canRestoreSession()).toBe(false);

        fetchMock.mockResolvedValueOnce(tokenResponse());
        expect(await auth.tryRestoreSignIn()).toBe(true);
        expect(auth.canRestoreSession()).toBe(true);
    });
});
