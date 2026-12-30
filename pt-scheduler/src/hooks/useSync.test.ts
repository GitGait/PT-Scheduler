import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { CalendarSyncedEvent } from "../api/calendar";

const google = vi.hoisted(() => ({ byCalendar: {} as Record<string, CalendarSyncedEvent[]> }));

vi.mock("../api/auth", () => ({
    isSignedIn: () => true,
    getAccessToken: async () => "token",
    AUTH_STATE_CHANGED_EVENT: "pt-scheduler:auth-state-changed",
}));
vi.mock("../api/sheets", () => ({}));
vi.mock("../api/calendar", () => ({
    createCalendarEvent: vi.fn(),
    updateCalendarEvent: vi.fn(),
    deleteCalendarEvent: vi.fn(),
    // Google's rule: the event ends after timeMin and starts before timeMax.
    listCalendarEvents: vi.fn(async (calendarId: string, min: string, max: string) =>
        (google.byCalendar[calendarId] ?? []).filter(
            (e) =>
                new Date(e.endDateTime) > new Date(min) && new Date(e.startDateTime) < new Date(max)
        )
    ),
}));

import { createCalendarEvent, listCalendarEvents, updateCalendarEvent } from "../api/calendar";
import { db } from "../db/schema";
import { syncQueueDB } from "../db/operations";
import { toLocalIsoDate } from "../utils/scheduling";
import { useSync } from "./useSync";

const anHourAgo = () => new Date(Date.now() - 60 * 60_000);

function dateDaysAgo(days: number): string {
    const d = new Date();
    d.setDate(d.getDate() - days);
    return toLocalIsoDate(d);
}

function addGoogleEvent(calendarId: string, id: string, daysAgo: number, patientId = "p1") {
    const date = dateDaysAgo(daysAgo);
    (google.byCalendar[calendarId] ??= []).push({
        googleEventId: `ev-${id}`,
        summary: "PT: Jane Doe",
        // Just after midnight, so it is always earlier in the day than "now".
        startDateTime: new Date(`${date}T00:00:00`).toISOString(),
        endDateTime: new Date(`${date}T00:15:00`).toISOString(),
        privateMetadata: {
            ptSchedulerAppointmentId: id,
            ptSchedulerPatientId: patientId,
            ptSchedulerPatientName: "Jane Doe",
            ptSchedulerStatus: "completed",
            ptSchedulerVisitType: "PT11",
        },
    });
}

async function addLocalVisit(calendarId: string, id: string, daysAgo: number) {
    await db.appointments.add({
        id,
        patientId: "p1",
        date: dateDaysAgo(daysAgo),
        startTime: "00:00",
        duration: 15,
        status: "completed",
        syncStatus: "synced",
        calendarEventId: `ev-${id}`,
        visitType: "PT11",
        createdAt: anHourAgo(),
        updatedAt: anHourAgo(),
    });
    await db.calendarEvents.put({
        id: `ev-${id}`,
        appointmentId: id,
        googleEventId: `ev-${id}`,
        calendarId,
        lastSyncedAt: anHourAgo(),
    });
}

const restoredKey = (calendarId: string) => `ptScheduler.pastVisitsRestored.${calendarId}`;

/** Mount the hook and wait for its start-up sync, which ends with the restore step. */
async function runSync(calendarId: string) {
    const config = { calendarId };
    const { result, unmount } = renderHook(() => useSync(config));
    await waitFor(() => expect(localStorage.getItem(restoredKey(calendarId))).not.toBeNull());
    await act(async () => {});
    await waitFor(() => expect(result.current.isSyncing).toBe(false));
    unmount();
}

const localIds = async () => (await db.appointments.toArray()).map((a) => a.id).sort();

describe("useSync calendar pull", () => {
    beforeEach(async () => {
        google.byCalendar = {};
        localStorage.clear();
        vi.clearAllMocks();
        await Promise.all([
            db.appointments.clear(),
            db.calendarEvents.clear(),
            db.patients.clear(),
            db.syncQueue.clear(),
        ]);
        await db.patients.add({
            id: "p1",
            fullName: "Jane Doe",
            nicknames: [],
            phoneNumbers: [],
            alternateContacts: [],
            address: "",
            status: "active",
            notes: "",
            createdAt: new Date(),
            updatedAt: new Date(),
        });
    });

    it("keeps visits on the day they turn 30 days old", async () => {
        for (const days of [29, 30, 31]) {
            await addLocalVisit("A", `d${days}`, days);
            addGoogleEvent("A", `d${days}`, days);
        }
        await runSync("A");
        expect(await localIds()).toEqual(["d29", "d30", "d31"]);
    });

    it("still removes a visit deleted in Google Calendar", async () => {
        await addLocalVisit("A", "gone", 5);
        await addLocalVisit("A", "kept", 5);
        addGoogleEvent("A", "kept", 5);
        await runSync("A");
        expect(await localIds()).toEqual(["kept"]);
    });

    it("only rewrites a visit and reloads the schedule when something changed", async () => {
        await addLocalVisit("A", "v1", 5);
        addGoogleEvent("A", "v1", 5);
        const before = await db.appointments.get("v1");
        const onSynced = vi.fn();
        window.addEventListener("pt-scheduler:appointments-synced", onSynced);

        await runSync("A");
        expect((await db.appointments.get("v1"))?.updatedAt).toEqual(before?.updatedAt);
        expect(onSynced).not.toHaveBeenCalled();

        google.byCalendar.A[0].privateMetadata.ptSchedulerStatus = "no-show";
        await runSync("A");
        expect((await db.appointments.get("v1"))?.status).toBe("no-show");
        expect(onSynced).toHaveBeenCalled();
        window.removeEventListener("pt-scheduler:appointments-synced", onSynced);
    });

    it("keeps visits from the previous calendar after switching", async () => {
        await addLocalVisit("A", "v1", -3);
        await runSync("B");
        expect(await localIds()).toEqual(["v1"]);
    });

    it("creates the event in the new calendar when a switched visit is edited", async () => {
        await addLocalVisit("A", "v1", -3);
        await syncQueueDB.add({ type: "update", entity: "appointment", data: { entityId: "v1" } });
        vi.mocked(updateCalendarEvent).mockRejectedValueOnce(
            new Error("Calendar API error (404): Not Found")
        );
        vi.mocked(createCalendarEvent).mockResolvedValueOnce("ev-new");

        await runSync("B");

        expect(createCalendarEvent).toHaveBeenCalledTimes(1);
        expect((await db.appointments.get("v1"))?.calendarEventId).toBe("ev-new");
        expect(await db.syncQueue.count()).toBe(0);
    });

    it("restores old visits once, without touching deleted ones or unknown patients", async () => {
        addGoogleEvent("A", "old", 90);
        addGoogleEvent("A", "deleted-patient", 91, "p-deleted");
        google.byCalendar.A[1].summary = "PT: Someone Else";
        addGoogleEvent("A", "stray", 92);
        delete google.byCalendar.A[2].privateMetadata.ptSchedulerAppointmentId;

        await runSync("A");

        expect(await localIds()).toEqual(["old"]);
        expect(await db.appointments.get("old")).toMatchObject({
            patientId: "p1",
            date: dateDaysAgo(90),
            status: "completed",
            visitType: "PT11",
            syncStatus: "synced",
        });
        expect(await db.patients.count()).toBe(1);

        // Second start: only the normal pull runs.
        const callsBefore = vi.mocked(listCalendarEvents).mock.calls.length;
        await runSync("A");
        await waitFor(() =>
            expect(vi.mocked(listCalendarEvents).mock.calls.length).toBeGreaterThan(callsBefore)
        );
        expect(vi.mocked(listCalendarEvents).mock.calls.length).toBe(callsBefore + 1);
    });

    it("brings a personal event's address over from another device", async () => {
        addGoogleEvent("A", "errand", 2, "__personal__");
        Object.assign(google.byCalendar.A[0].privateMetadata, {
            ptSchedulerIsPersonal: "true",
            ptSchedulerPersonalAddress: "1 Main St",
        });
        await runSync("A");
        expect((await db.appointments.get("errand"))?.address).toBe("1 Main St");
    });
});
