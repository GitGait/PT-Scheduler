import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import handler from "./refresh";

async function refreshWhenGoogleSays(status: number, body: unknown) {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));
    const res = { code: 0, cookie: "", status: vi.fn(), json: vi.fn(), setHeader: vi.fn(), end: vi.fn() };
    res.status.mockImplementation((code: number) => {
        res.code = code;
        return res;
    });
    res.setHeader.mockImplementation((name: string, value: string) => {
        if (name === "Set-Cookie") res.cookie = value;
    });
    const req = { method: "POST", headers: { cookie: "refresh_token=abc" } };
    await handler(req as unknown as VercelRequest, res as unknown as VercelResponse);
    return res;
}

describe("auth refresh", () => {
    beforeEach(() => {
        vi.stubEnv("VITE_GOOGLE_CLIENT_ID", "id");
        vi.stubEnv("GOOGLE_CLIENT_SECRET", "secret");
        vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it("keeps the session when Google has a temporary problem", async () => {
        const res = await refreshWhenGoogleSays(503, { error: "internal_failure" });
        expect(res.code).toBe(502);
        expect(res.cookie).toBe("");
    });

    it("ends the session when the sign-in was revoked", async () => {
        const res = await refreshWhenGoogleSays(400, { error: "invalid_grant" });
        expect(res.code).toBe(401);
        expect(res.cookie).toContain("Max-Age=0");
    });
});
