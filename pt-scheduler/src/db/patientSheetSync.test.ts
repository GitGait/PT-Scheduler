import { describe, it, expect, beforeEach } from "vitest";
import { db } from "./schema";
import { reconcilePatientsFromSheetSnapshot } from "./patientSheetSync";
import type { Patient, PatientStatus } from "../types";

function makePatient(id: string, status: PatientStatus): Patient {
    return {
        id,
        fullName: `Patient ${id}`,
        nicknames: [],
        phoneNumbers: [],
        alternateContacts: [],
        address: "",
        status,
        notes: "",
        createdAt: new Date(),
        updatedAt: new Date(),
    };
}

describe("reconcilePatientsFromSheetSnapshot", () => {
    const sheetId = "sheet-1";

    beforeEach(async () => {
        localStorage.clear();
        await db.patients.clear();
        await db.syncQueue.clear();
    });

    it("keeps patients whose tab could not be read", async () => {
        const active = makePatient("a", "active");
        const discharged = makePatient("d", "discharged");
        await reconcilePatientsFromSheetSnapshot(sheetId, [active, discharged]);

        // Discharge tab renamed: its patients are absent from the snapshot.
        const result = await reconcilePatientsFromSheetSnapshot(sheetId, [active], {
            keepStatuses: ["discharged"],
        });

        expect(result.deleted).toBe(0);
        expect(await db.patients.get("d")).toBeDefined();
    });

    it("reads the email from the notes when the sheet has no email column", async () => {
        const fromSheet = { ...makePatient("a", "active"), notes: "Gate 12\nEmail: a@b.com" };
        await reconcilePatientsFromSheetSnapshot(sheetId, [fromSheet]);
        expect((await db.patients.get("a"))?.email).toBe("a@b.com");

        await reconcilePatientsFromSheetSnapshot(sheetId, [{ ...fromSheet, notes: "Gate 12" }]);
        expect((await db.patients.get("a"))?.email).toBeUndefined();
    });

    it("still removes patients deleted from a readable tab", async () => {
        await reconcilePatientsFromSheetSnapshot(sheetId, [makePatient("a", "active"), makePatient("b", "active")]);

        const result = await reconcilePatientsFromSheetSnapshot(sheetId, [makePatient("a", "active")]);

        expect(result.deleted).toBe(1);
        expect(await db.patients.get("b")).toBeUndefined();
    });

    it("holds back deletions when most of a tab vanishes, until confirmed", async () => {
        const all = ["a", "b", "c", "d"].map((id) => makePatient(id, "active"));
        await reconcilePatientsFromSheetSnapshot(sheetId, all);

        const blocked = await reconcilePatientsFromSheetSnapshot(sheetId, []);
        expect(blocked).toMatchObject({ deleted: 0, blockedDeletes: 4 });
        expect(await db.patients.count()).toBe(4);

        const confirmed = await reconcilePatientsFromSheetSnapshot(sheetId, [], { allowMassDelete: true });
        expect(confirmed).toMatchObject({ deleted: 4, blockedDeletes: 0 });
        expect(await db.patients.count()).toBe(0);
    });
});
