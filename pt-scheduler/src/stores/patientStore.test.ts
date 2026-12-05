import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/schema";
import { patientDB } from "../db/operations";

// Mock syncStore with sheets sync OFF but calendar sync ON, so every
// syncQueueDB.add call below is unambiguously the calendar fan-out.
vi.mock("./syncStore", () => ({
    useSyncStore: {
        getState: () => ({
            spreadsheetId: "",
            calendarId: "cal-1",
            refreshPendingCount: vi.fn().mockResolvedValue(undefined),
        }),
    },
}));

// Mock syncQueueDB so enqueuePatientSync short-circuits before reaching it.
vi.mock("../db/operations", async (importOriginal) => {
    const real = await importOriginal<typeof import("../db/operations")>();
    return {
        ...real,
        syncQueueDB: {
            add: vi.fn().mockResolvedValue(1),
        },
    };
});

import { usePatientStore } from "./patientStore";
import { syncQueueDB } from "../db/operations";
import { useUndoStore, __resetUndoModuleState, type UndoPatientEntry } from "./undoStore";
import type { Appointment } from "../types";

const basePatient = {
    fullName: "Doe, John",
    nicknames: [],
    phoneNumbers: [],
    alternateContacts: [],
    address: "123 Main St",
    status: "active" as const,
    notes: "",
};

describe("usePatientStore.update — lat/lng auto-clear", () => {
    beforeEach(async () => {
        await db.patients.clear();
        vi.clearAllMocks();
        usePatientStore.setState({ patients: [], loading: false, error: null, searchQuery: "" });
    });

    it("clears lat/lng when address changes without explicit coords", async () => {
        // Seed patient with coords
        const id = await patientDB.add({ ...basePatient, lat: 40, lng: -74 });

        await usePatientStore.getState().update(id, { address: "456 Oak Ave" });

        const saved = await patientDB.get(id);
        expect(saved?.lat).toBeUndefined();
        expect(saved?.lng).toBeUndefined();
        expect(saved?.address).toBe("456 Oak Ave");
    });

    it("does NOT clear coords when updating fields other than address", async () => {
        const id = await patientDB.add({ ...basePatient, lat: 40, lng: -74 });

        await usePatientStore.getState().update(id, { notes: "x" });

        const saved = await patientDB.get(id);
        expect(saved?.lat).toBe(40);
        expect(saved?.lng).toBe(-74);
    });

    it("preserves explicit new coords when address and coords both change", async () => {
        const id = await patientDB.add({ ...basePatient, lat: 40, lng: -74 });

        await usePatientStore.getState().update(id, { address: "789 Pine Rd", lat: 41, lng: -75 });

        const saved = await patientDB.get(id);
        expect(saved?.lat).toBe(41);
        expect(saved?.lng).toBe(-75);
        expect(saved?.address).toBe("789 Pine Rd");
    });
});

describe("usePatientStore.update — undo recording", () => {
    beforeEach(async () => {
        await db.patients.clear();
        vi.clearAllMocks();
        useUndoStore.getState().clearHistory();
        __resetUndoModuleState();
        usePatientStore.setState({ patients: [], loading: false, error: null, searchQuery: "" });
    });

    it("captures lat/lng in `before` when an address edit nulls them", async () => {
        const id = await patientDB.add({ ...basePatient, lat: 40, lng: -74 });

        await usePatientStore.getState().update(id, { address: "456 Oak Ave" });

        const entries = useUndoStore.getState().entries;
        expect(entries).toHaveLength(1);

        const entry = entries[0] as UndoPatientEntry;
        expect(entry.kind).toBe("patient");
        expect(entry.patientId).toBe(id);
        // Keyed off finalChanges, so the geocode is restorable — not just the address.
        expect(entry.before).toEqual({ address: "123 Main St", lat: 40, lng: -74 });
        expect(entry.after).toEqual({ address: "456 Oak Ave", lat: undefined, lng: undefined });
    });

    it("records only the touched keys for an ordinary edit", async () => {
        const id = await patientDB.add({ ...basePatient, notes: "old" });

        await usePatientStore.getState().update(id, { notes: "new" });

        const entry = useUndoStore.getState().entries[0] as UndoPatientEntry;
        expect(entry.before).toEqual({ notes: "old" });
        expect(entry.after).toEqual({ notes: "new" });
    });

    it("records nothing for a no-op edit", async () => {
        const id = await patientDB.add(basePatient);

        await usePatientStore.getState().update(id, { fullName: basePatient.fullName });

        expect(useUndoStore.getState().entries).toHaveLength(0);
    });

    it("records nothing when record: false", async () => {
        const id = await patientDB.add(basePatient);

        await usePatientStore.getState().update(id, { notes: "x" }, { record: false });

        expect(useUndoStore.getState().entries).toHaveLength(0);
    });

    it("records nothing when the update rethrows", async () => {
        const spy = vi.spyOn(patientDB, "update").mockRejectedValueOnce(new Error("db down"));
        const id = await patientDB.add(basePatient);

        await expect(usePatientStore.getState().update(id, { notes: "x" })).rejects.toThrow("db down");

        expect(useUndoStore.getState().entries).toHaveLength(0);
        spy.mockRestore();
    });
});

describe("usePatientStore.update — calendar refresh fan-out", () => {
    beforeEach(async () => {
        await db.patients.clear();
        await db.appointments.clear();
        vi.clearAllMocks();
        usePatientStore.setState({ patients: [], loading: false, error: null, searchQuery: "" });
    });

    function makeAppointment(overrides: Partial<Appointment> & { id: string; patientId: string }): Appointment {
        return {
            date: "2026-08-10",
            startTime: "09:00",
            duration: 45,
            status: "scheduled",
            syncStatus: "synced",
            visitType: null,
            calendarEventId: `evt-${overrides.id}`,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...overrides,
        };
    }

    /** Queue rows the fan-out produced, ignoring order. */
    const enqueuedAppointmentIds = () =>
        vi.mocked(syncQueueDB.add).mock.calls
            .map(([item]) => item)
            .filter((item) => item.entity === "appointment" && item.type === "update")
            .map((item) => item.data.entityId)
            .sort();

    it("enqueues an update for every calendar-synced appointment on rename", async () => {
        const id = await patientDB.add(basePatient);
        await db.appointments.bulkPut([
            makeAppointment({ id: "a1", patientId: id }),
            makeAppointment({ id: "a2", patientId: id }),
        ]);

        await usePatientStore.getState().update(id, { fullName: "Doe, Jonathan" });

        expect(enqueuedAppointmentIds()).toEqual(["a1", "a2"]);
    });

    it("skips appointments that are not on the calendar yet", async () => {
        const id = await patientDB.add(basePatient);
        await db.appointments.bulkPut([
            makeAppointment({ id: "a1", patientId: id }),
            makeAppointment({ id: "a2", patientId: id, calendarEventId: undefined, syncStatus: "local" }),
        ]);

        await usePatientStore.getState().update(id, { fullName: "Doe, Jonathan" });

        expect(enqueuedAppointmentIds()).toEqual(["a1"]);
    });

    it("skips cancelled appointments", async () => {
        const id = await patientDB.add(basePatient);
        await db.appointments.bulkPut([
            makeAppointment({ id: "a1", patientId: id }),
            makeAppointment({ id: "a2", patientId: id, status: "cancelled" }),
        ]);

        await usePatientStore.getState().update(id, { fullName: "Doe, Jonathan" });

        expect(enqueuedAppointmentIds()).toEqual(["a1"]);
    });

    it("does not fan out when an unrelated field changes", async () => {
        const id = await patientDB.add(basePatient);
        await db.appointments.bulkPut([makeAppointment({ id: "a1", patientId: id })]);

        await usePatientStore.getState().update(id, { notes: "Gate code 4412" });

        expect(enqueuedAppointmentIds()).toEqual([]);
    });

    it("does not fan out when the name is submitted unchanged", async () => {
        const id = await patientDB.add(basePatient);
        await db.appointments.bulkPut([makeAppointment({ id: "a1", patientId: id })]);

        await usePatientStore.getState().update(id, { fullName: basePatient.fullName });

        expect(enqueuedAppointmentIds()).toEqual([]);
    });

    it("fans out on an address change too, since it is the event location", async () => {
        const id = await patientDB.add(basePatient);
        await db.appointments.bulkPut([makeAppointment({ id: "a1", patientId: id })]);

        await usePatientStore.getState().update(id, { address: "456 Oak Ave" });

        expect(enqueuedAppointmentIds()).toEqual(["a1"]);
    });

    it("leaves another patient's appointments alone", async () => {
        const id = await patientDB.add(basePatient);
        const otherId = await patientDB.add({ ...basePatient, fullName: "Roe, Jane" });
        await db.appointments.bulkPut([
            makeAppointment({ id: "a1", patientId: id }),
            makeAppointment({ id: "b1", patientId: otherId }),
        ]);

        await usePatientStore.getState().update(id, { fullName: "Doe, Jonathan" });

        expect(enqueuedAppointmentIds()).toEqual(["a1"]);
    });
});

describe("usePatientStore.delete — visits", () => {
    const seedVisit = (patientId: string, date: string) =>
        db.appointments.add({
            id: `apt-${patientId}-${date}`,
            patientId,
            date,
            startTime: "09:00",
            duration: 60,
            status: "scheduled",
            syncStatus: "local",
            createdAt: new Date(),
            updatedAt: new Date(),
        } as Appointment);

    beforeEach(async () => {
        await db.patients.clear();
        await db.appointments.clear();
        vi.clearAllMocks();
        __resetUndoModuleState();
        useUndoStore.setState({ entries: [] });
        usePatientStore.setState({ patients: [], loading: false, error: null, searchQuery: "" });
    });

    it("keeps the patient's visits by default", async () => {
        const id = await patientDB.add(basePatient);
        await seedVisit(id, "2026-12-08");

        await usePatientStore.getState().delete(id);

        expect(await patientDB.get(id)).toBeUndefined();
        expect(await db.appointments.where("patientId").equals(id).count()).toBe(1);
    });

    it("removes only that patient's visits with deleteVisits", async () => {
        const id = await patientDB.add(basePatient);
        const otherId = await patientDB.add({ ...basePatient, fullName: "Roe, Jane" });
        await seedVisit(id, "2026-12-08");
        await seedVisit(id, "2026-11-20");
        await seedVisit(otherId, "2026-12-08");

        await usePatientStore.getState().delete(id, { deleteVisits: true });

        expect(await db.appointments.where("patientId").equals(id).count()).toBe(0);
        expect(await db.appointments.where("patientId").equals(otherId).count()).toBe(1);
        // No undo entries for an orphan-producing restore
        expect(useUndoStore.getState().entries).toHaveLength(0);
    });
});
