import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { requireSignedIn } from "./_cors";

const fetchMock = vi.fn();
let tokenNumber = 0;

function call(authorization?: string) {
    const res = { code: 0, status: vi.fn(), json: vi.fn() };
    res.status.mockImplementation((code: number) => {
        res.code = code;
        return res;
    });
    const req = { headers: { authorization } } as unknown as VercelRequest;
    return requireSignedIn(req, res as unknown as VercelResponse).then((rejected) => ({
        rejected,
        code: res.code,
    }));
}
// Verified tokens are remembered, so each test uses its own.
const freshToken = () => `Bearer token-${++tokenNumber}`;
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("requireSignedIn", () => {
    beforeEach(() => {
        fetchMock.mockReset();
        vi.stubGlobal("fetch", fetchMock);
        vi.stubEnv("VITE_GOOGLE_CLIENT_ID", "my-app");
        vi.stubEnv("ALLOWED_GOOGLE_EMAILS", "");
        vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it("rejects a request without a token, without calling Google", async () => {
        expect(await call()).toEqual({ rejected: true, code: 401 });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("rejects invalid tokens and tokens issued to another app", async () => {
        fetchMock.mockResolvedValueOnce(reply({ error: "invalid_token" }, 400));
        expect(await call(freshToken())).toEqual({ rejected: true, code: 401 });
        fetchMock.mockResolvedValueOnce(reply({ aud: "other-app", expires_in: "3000" }));
        expect(await call(freshToken())).toEqual({ rejected: true, code: 401 });
    });

    it("accepts this app's token and remembers it", async () => {
        fetchMock.mockResolvedValueOnce(reply({ aud: "my-app", expires_in: "3000" }));
        const token = freshToken();
        expect((await call(token)).rejected).toBe(false);
        expect((await call(token)).rejected).toBe(false);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("limits access to the allowed accounts when a list is set", async () => {
        vi.stubEnv("ALLOWED_GOOGLE_EMAILS", "me@example.com, other@example.com");
        fetchMock
            .mockResolvedValueOnce(reply({ aud: "my-app", expires_in: "3000" }))
            .mockResolvedValueOnce(reply({ id: "stranger@example.com" }));
        expect(await call(freshToken())).toEqual({ rejected: true, code: 403 });
        fetchMock
            .mockResolvedValueOnce(reply({ aud: "my-app", expires_in: "3000" }))
            .mockResolvedValueOnce(reply({ id: "Me@example.com" }));
        expect((await call(freshToken())).rejected).toBe(false);
    });

    it("answers 503 when Google can't be reached", async () => {
        fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
        expect(await call(freshToken())).toEqual({ rejected: true, code: 503 });
    });
});
