import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./auth", () => ({ getAccessToken: vi.fn(async () => "test-token") }));
vi.mock("./request", () => ({ fetchWithTimeout: vi.fn() }));

import { fetchWithTimeout } from "./request";
import { calendarEventIdForAppointment, createCalendarEvent, deleteCalendarEvent, listCalendarEvents } from "./calendar";
import type { Appointment } from "../types";

const fetchMock = vi.mocked(fetchWithTimeout);

const appointment: Appointment = {
    id: "3f2b8c1e-9a4d-4e6f-b7a0-1c2d3e4f5a6b",
    patientId: "patient-1",
    date: "2026-12-07",
    startTime: "09:00",
    duration: 45,
    status: "scheduled",
    visitType: null,
    syncStatus: "pending",
    createdAt: new Date(),
    updatedAt: new Date(),
};

const expectedId = "pts3f2b8c1e9a4d4e6fb7a01c2d3e4f5a6b";

function jsonResponse(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
    });
}

describe("calendarEventIdForAppointment", () => {
    it("turns a UUID into a valid Google event ID", () => {
        expect(calendarEventIdForAppointment(appointment.id)).toBe(expectedId);
    });

    it("returns undefined for IDs Google wouldn't accept", () => {
        expect(calendarEventIdForAppointment("has_underscore!")).toBeUndefined();
        expect(calendarEventIdForAppointment("WXYZ")).toBeUndefined();
    });
});

describe("createCalendarEvent", () => {
    beforeEach(() => {
        fetchMock.mockReset();
    });

    it("sends the appointment's fixed event ID", async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: expectedId }));

        const id = await createCalendarEvent("cal", appointment, "Jane Doe");

        expect(id).toBe(expectedId);
        const [, init] = fetchMock.mock.calls[0];
        const body = JSON.parse(String(init?.body)) as { id?: string; status?: string };
        expect(body.id).toBe(expectedId);
        expect(body.status).toBe("confirmed");
    });

    it("updates the existing event instead of failing when it already exists", async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse(409, { error: { message: "The requested identifier already exists." } }))
            .mockResolvedValueOnce(jsonResponse(200, { id: expectedId }));

        const id = await createCalendarEvent("cal", appointment, "Jane Doe");

        expect(id).toBe(expectedId);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        const [url, init] = fetchMock.mock.calls[1];
        expect(init?.method).toBe("PUT");
        expect(String(url)).toContain(`/events/${expectedId}`);
    });

    it("still throws other errors", async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse(500, { error: { message: "Backend Error" } }));

        await expect(createCalendarEvent("cal", appointment, "Jane Doe")).rejects.toThrow("Backend Error");
    });
});

describe("listCalendarEvents", () => {
    const item = (id: string) => ({
        id,
        start: { dateTime: "2026-12-07T09:00:00Z" },
        end: { dateTime: "2026-12-07T10:00:00Z" },
    });

    beforeEach(() => {
        fetchMock.mockReset();
    });

    it("follows result pages until the last one", async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse(200, { items: [item("a")], nextPageToken: "page2" }))
            .mockResolvedValueOnce(jsonResponse(200, { items: [item("b")] }));

        const events = await listCalendarEvents("cal", "min", "max");

        expect(events.map((e) => e.googleEventId)).toEqual(["a", "b"]);
        expect(String(fetchMock.mock.calls[1][0])).toContain("pageToken=page2");
    });

    it("throws instead of returning a partial list when a later page fails", async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse(200, { items: [item("a")], nextPageToken: "page2" }))
            .mockResolvedValueOnce(jsonResponse(500, {}));

        await expect(listCalendarEvents("cal", "min", "max")).rejects.toThrow("(500)");
    });
});

describe("deleteCalendarEvent", () => {
    it("treats an event Google already deleted as done", async () => {
        for (const status of [404, 410]) {
            fetchMock.mockResolvedValueOnce(jsonResponse(status, {}));
            await expect(deleteCalendarEvent("cal", "ev")).resolves.toBeUndefined();
        }
        fetchMock.mockResolvedValueOnce(jsonResponse(500, {}));
        await expect(deleteCalendarEvent("cal", "ev")).rejects.toThrow("(500)");
    });
});
