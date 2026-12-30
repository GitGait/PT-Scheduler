import { beforeEach, describe, expect, it } from "vitest";
import { db } from "./schema";
import { createBackup, parseBackup, previewRestore, restoreBackup, type GoogleContents } from "./backup";
import { getDeletedAppointmentIds, getDeletedPatientIds, patientDB, trackDeletedAppointmentId } from "./operations";
import type { Appointment, Patient } from "../types";

const at = new Date("2026-01-05T10:00:00Z");
const patient = (id: string, extra: Partial<Patient> = {}): Patient => ({
    id,
    fullName: `Name ${id.toUpperCase()}`,
    nicknames: [],
    phoneNumbers: [{ number: `555-000-${id}` }],
    alternateContacts: [],
    address: "",
    status: "active",
    notes: "",
    createdAt: at,
    updatedAt: at,
    ...extra,
});
const visit = (id: string, patientId: string): Appointment => ({
    id,
    patientId,
    date: "2026-01-06",
    startTime: "09:00",
    duration: 45,
    status: "scheduled",
    syncStatus: "synced",
    calendarEventId: `ev-${id}`,
    visitType: "PT11",
    chipNotes: ["Gate 12"],
    createdAt: at,
    updatedAt: at,
});
const noGoogle: GoogleContents = { sheet: null, calendar: null };
const config = { spreadsheetId: "s", calendarId: "c" };
const throughFile = async () => parseBackup(JSON.stringify(await createBackup(config)));
const queued = async () =>
    (await db.syncQueue.toArray()).map((i) => `${i.type} ${i.entity} ${i.data.entityId}`).sort();

describe("backup", () => {
    beforeEach(async () => {
        localStorage.clear();
        await Promise.all(db.tables.map((t) => t.clear()));
        await db.patients.bulkAdd([patient("a"), patient("b", { status: "for-other-pt", forOtherPtAt: at })]);
        await db.appointments.bulkAdd([visit("v1", "a"), visit("v2", "b")]);
        await db.dayNotes.add({
            id: "n1", date: "2026-01-06", text: "Lunch", color: "blue", startMinutes: 720, createdAt: at, updatedAt: at,
        });
    });

    it("brings everything back onto an empty device", async () => {
        const before = await db.patients.toArray();
        const backup = await throughFile();
        await Promise.all(db.tables.map((t) => t.clear()));

        expect(await restoreBackup(backup, noGoogle)).toEqual({ patients: 2, visits: 2, dayNotes: 1, visitTypes: 0 });
        expect(await db.patients.toArray()).toEqual(before);
        expect(await db.appointments.get("v1")).toMatchObject({ chipNotes: ["Gate 12"], createdAt: at, syncStatus: "local" });
        expect((await db.dayNotes.get("n1"))?.color).toBe("blue");
        expect(await queued()).toEqual([]);
    });

    it("never changes what is already in the app", async () => {
        const backup = await throughFile();
        await db.patients.update("a", { fullName: "New Name" });
        await db.appointments.update("v1", { startTime: "13:00" });
        expect((await previewRestore(backup)).counts).toEqual({ patients: 0, visits: 0, dayNotes: 0, visitTypes: 0 });
        await restoreBackup(backup, noGoogle);
        expect((await db.patients.get("a"))?.fullName).toBe("New Name");
        expect((await db.appointments.get("v1"))?.startTime).toBe("13:00");
    });

    it("sends Google only what it doesn't have, and cancels a waiting delete", async () => {
        const backup = await throughFile();
        await patientDB.delete("a");
        await patientDB.delete("b");
        await db.appointments.clear();
        trackDeletedAppointmentId("v1");
        await db.syncQueue.add({
            type: "delete", entity: "appointment", data: { entityId: "v1", calendarEventId: "ev-v1" },
            timestamp: at, retryCount: 0, status: "pending",
        });

        await restoreBackup(backup, {
            sheet: { patientIds: new Set(["b"]), dayNoteIds: new Set(), visitTypeCodes: new Set() },
            calendar: { calendarId: "c", eventIdByAppointmentId: new Map([["v2", "ev-v2"]]) },
        });

        expect(await queued()).toEqual(["create appointment v1", "create patient a"]);
        const v1 = await db.appointments.get("v1");
        expect(v1?.syncStatus).toBe("pending");
        expect(v1?.calendarEventId).toBeUndefined();
        expect(await db.appointments.get("v2")).toMatchObject({ syncStatus: "synced", calendarEventId: "ev-v2" });
        expect((await db.calendarEvents.get("ev-v2"))?.appointmentId).toBe("v2");
        expect(getDeletedPatientIds().size).toBe(0);
        expect(getDeletedAppointmentIds().size).toBe(0);
    });

    it("gives a merged patient's visits to the patient they were merged into", async () => {
        const backup = await throughFile();
        await db.appointments.clear();
        await db.patients.delete("a");
        await db.patients.add(patient("kept", { fullName: "Name A", phoneNumbers: [{ number: "555-000-a" }] }));

        expect((await restoreBackup(backup, noGoogle)).patients).toBe(0);
        expect((await db.appointments.get("v1"))?.patientId).toBe("kept");
    });

    it("refuses other files", () => {
        expect(() => parseBackup("hello")).toThrow(/isn't a PT Scheduler backup/);
        expect(() => parseBackup('{"a":1}')).toThrow(/isn't a PT Scheduler backup/);
        expect(() => parseBackup('{"app":"pt-scheduler","version":2}')).toThrow(/newer version/);
    });
});
