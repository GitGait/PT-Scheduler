import { db } from "./schema";
import type { Patient, PatientStatus, SyncQueueItem } from "../types";
import { splitEmailFromNotes } from "../utils/chipNoteText";

const SHEET_PATIENT_IDS_KEY_PREFIX = "ptScheduler.sheetPatientIds.";

export interface PatientSheetSyncResult {
    upserted: number;
    deleted: number;
    /** Deletions held back because too many patients vanished from the sheet at once. */
    blockedDeletes: number;
}

/**
 * Reconcile local patients against the current Google Sheets snapshot.
 * - Upserts all sheet patients locally.
 * - Deletes local patients that were previously tracked from this sheet but are now missing.
 * - Preserves IDs that still have unsynced local patient queue items.
 * - Holds back deletions when most patients of one tab vanish at once, which
 *   looks like a cleared or damaged sheet rather than real deletions.
 */
export async function reconcilePatientsFromSheetSnapshot(
    spreadsheetId: string,
    sheetPatients: Patient[],
    options?: {
        /** Don't delete local patients with these statuses (their tab was unreadable). */
        keepStatuses?: PatientStatus[];
        /** The user confirmed that a large removal is intentional. */
        allowMassDelete?: boolean;
    }
): Promise<PatientSheetSyncResult> {
    const keepStatuses = new Set(options?.keepStatuses ?? []);
    const pendingPatientIds = await getPendingPatientSyncIds();

    let upsertedCount = 0;
    for (const patient of sheetPatients) {
        if (pendingPatientIds.has(patient.id)) {
            continue; // Skip — local version has unsaved changes
        }
        const patientToSave = { ...patient };
        // Without an email column in the sheet, the notes line carries it.
        patientToSave.email ||= splitEmailFromNotes(patient.notes).email || undefined;
        const existing = await db.patients.get(patient.id);
        if (existing) {
            // Preserve local-only fields that the sheet doesn't have
            if (existing.chipNote && !patientToSave.chipNote) {
                patientToSave.chipNote = existing.chipNote;
            }
            if (existing.chipNotes?.length && !patientToSave.chipNotes?.length) {
                patientToSave.chipNotes = existing.chipNotes;
            }
            if (existing.chipNoteColor && !patientToSave.chipNoteColor) {
                patientToSave.chipNoteColor = existing.chipNoteColor;
            }
            if (existing.facilityName && !patientToSave.facilityName) {
                patientToSave.facilityName = existing.facilityName;
            }
            // Preserve original creation timestamp
            patientToSave.createdAt = existing.createdAt;
        }
        await db.patients.put(patientToSave);
        upsertedCount++;
    }

    const currentSheetIds = new Set(
        sheetPatients.map((patient) => patient.id).filter(Boolean)
    );
    const previouslyTrackedIds = readTrackedSheetPatientIds(spreadsheetId);

    const toDelete: Patient[] = [];
    const trackedPerTab = new Map<string, number>();
    for (const patientId of previouslyTrackedIds) {
        const existing = await db.patients.get(patientId);
        if (!existing) {
            continue;
        }
        const tab = getTabKey(existing.status);
        trackedPerTab.set(tab, (trackedPerTab.get(tab) ?? 0) + 1);

        if (currentSheetIds.has(patientId) || pendingPatientIds.has(patientId)) {
            continue;
        }
        if (keepStatuses.has(existing.status)) {
            currentSheetIds.add(patientId); // keep tracking until the tab is back
            continue;
        }

        toDelete.push(existing);
    }

    let deleted = 0;
    let blockedDeletes = 0;
    for (const patient of toDelete) {
        const tab = getTabKey(patient.status);
        const missing = toDelete.filter((p) => getTabKey(p.status) === tab).length;
        const tracked = trackedPerTab.get(tab) ?? 0;
        const looksDamaged =
            (missing >= 3 && missing * 2 > tracked) || (missing === 2 && tracked === 2);
        if (looksDamaged && !options?.allowMassDelete) {
            blockedDeletes += 1;
            currentSheetIds.add(patient.id); // keep tracking so a later sync can still remove it
            continue;
        }
        await db.patients.delete(patient.id);
        deleted += 1;
    }

    writeTrackedSheetPatientIds(spreadsheetId, currentSheetIds);
    return {
        upserted: upsertedCount,
        deleted,
        blockedDeletes,
    };
}

/** Which sheet tab a patient with this status lives in. */
function getTabKey(status: PatientStatus): string {
    return status === "discharged" || status === "for-other-pt" ? status : "current";
}

function readTrackedSheetPatientIds(spreadsheetId: string): Set<string> {
    if (typeof window === "undefined") {
        return new Set<string>();
    }

    const raw = window.localStorage.getItem(getSheetPatientIdsStorageKey(spreadsheetId));
    if (!raw) {
        return new Set<string>();
    }

    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) {
            return new Set<string>();
        }
        return new Set(
            parsed
                .map((value) => (typeof value === "string" ? value.trim() : ""))
                .filter(Boolean)
        );
    } catch {
        return new Set<string>();
    }
}

function writeTrackedSheetPatientIds(spreadsheetId: string, ids: Set<string>): void {
    if (typeof window === "undefined") {
        return;
    }

    const serialized = JSON.stringify([...ids]);
    window.localStorage.setItem(getSheetPatientIdsStorageKey(spreadsheetId), serialized);
}

function getSheetPatientIdsStorageKey(spreadsheetId: string): string {
    return `${SHEET_PATIENT_IDS_KEY_PREFIX}${spreadsheetId}`;
}

async function getPendingPatientSyncIds(): Promise<Set<string>> {
    const items = await db.syncQueue.toArray();
    const pendingIds = new Set<string>();

    for (const item of items) {
        if (item.entity !== "patient") {
            continue;
        }
        if (item.status === "synced") {
            continue;
        }

        const entityId = getEntityId(item);
        if (entityId) {
            pendingIds.add(entityId);
        }
    }

    return pendingIds;
}

function getEntityId(item: SyncQueueItem): string {
    return item.data.entityId;
}
