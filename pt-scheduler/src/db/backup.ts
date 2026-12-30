/**
 * Backup file export and restore.
 *
 * Restore only adds records that are missing from this device. It never
 * overwrites or deletes anything, so an old backup can't undo newer work.
 */

import { db } from "./schema";
import { clearDeletedAppointmentId, clearDeletedPatientId } from "./operations";
import { arePatientsLikelyDuplicate } from "./patientDedupe";
import { backupFileSchema, parseWithSchema } from "../utils/validation";
import { PERSONAL_PATIENT_ID } from "../utils/personalEventColors";
import { getHomeBase } from "../utils/scheduling";
import type {
    Appointment,
    DayNote,
    Patient,
    QuickNote,
    SyncEntity,
    SyncQueueItem,
    VisitTypeDef,
} from "../types";

export interface BackupFile {
    app: "pt-scheduler";
    version: 1;
    exportedAt: Date;
    patients: Patient[];
    appointments: Appointment[];
    dayNotes: DayNote[];
    visitTypes: VisitTypeDef[];
    quickNotes: QuickNote[];
    settings: {
        spreadsheetId: string;
        calendarId: string;
        homeBase: { address: string; lat: number; lng: number };
    };
}

/** What a restore would add, or has added. */
export interface RestoreCounts {
    patients: number;
    visits: number;
    dayNotes: number;
    visitTypes: number;
}

/**
 * What Google already has. Records found here aren't pushed: Google's copy may
 * be newer than the backup, and the next sync brings it in.
 */
export interface GoogleContents {
    /** Null when patient/notes sync isn't set up. */
    sheet: { patientIds: Set<string>; dayNoteIds: Set<string>; visitTypeCodes: Set<string> } | null;
    /** Null when calendar sync isn't set up. */
    calendar: { calendarId: string; eventIdByAppointmentId: Map<string, string> } | null;
}

export async function createBackup(
    syncConfig: { spreadsheetId: string; calendarId: string }
): Promise<BackupFile> {
    const [patients, appointments, dayNotes, visitTypes, quickNotes] = await Promise.all([
        db.patients.toArray(),
        db.appointments.toArray(),
        db.dayNotes.toArray(),
        db.visitTypes.toArray(),
        db.quickNotes.toArray(),
    ]);
    return {
        app: "pt-scheduler",
        version: 1,
        exportedAt: new Date(),
        patients,
        appointments,
        dayNotes,
        visitTypes,
        quickNotes,
        settings: {
            spreadsheetId: syncConfig.spreadsheetId,
            calendarId: syncConfig.calendarId,
            homeBase: getHomeBase(),
        },
    };
}

/** Read a backup file's text. Throws a readable error for any other file. */
export function parseBackup(text: string): BackupFile {
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch {
        throw new Error("That file isn't a PT Scheduler backup, or it is damaged.");
    }
    if ((raw as { app?: unknown } | null)?.app !== "pt-scheduler") {
        throw new Error("That file isn't a PT Scheduler backup.");
    }
    return parseWithSchema(backupFileSchema, raw, "Backup file") as unknown as BackupFile;
}

interface MissingRecords {
    patients: Patient[];
    visits: Appointment[];
    dayNotes: DayNote[];
    visitTypes: VisitTypeDef[];
}

async function findMissing(backup: BackupFile): Promise<MissingRecords> {
    const localPatients = await db.patients.toArray();
    const localPatientIds = new Set(localPatients.map((p) => p.id));

    // A patient merged into another one since the backup comes back as that
    // other patient, not as a duplicate.
    const mergedInto = new Map<string, string>();
    const patients: Patient[] = [];
    for (const patient of backup.patients) {
        if (localPatientIds.has(patient.id)) continue;
        const twin = localPatients.find((p) => arePatientsLikelyDuplicate(p, patient));
        if (twin) mergedInto.set(patient.id, twin.id);
        else patients.push(patient);
    }

    const visitIds = new Set(await db.appointments.toCollection().primaryKeys());
    const dayNoteIds = new Set(await db.dayNotes.toCollection().primaryKeys());
    const visitTypeCodes = new Set(await db.visitTypes.toCollection().primaryKeys());

    return {
        patients,
        visits: backup.appointments
            .filter((a) => !visitIds.has(a.id))
            .map((a) => ({ ...a, patientId: mergedInto.get(a.patientId) ?? a.patientId })),
        dayNotes: backup.dayNotes.filter((n) => !dayNoteIds.has(n.id)),
        visitTypes: backup.visitTypes.filter((t) => !visitTypeCodes.has(t.code)),
    };
}

function countMissing(missing: MissingRecords): RestoreCounts {
    return {
        patients: missing.patients.length,
        visits: missing.visits.length,
        dayNotes: missing.dayNotes.length,
        visitTypes: missing.visitTypes.length,
    };
}

/** Preview a restore: the counts, and the dates the missing visits span. */
export async function previewRestore(
    backup: BackupFile
): Promise<{ counts: RestoreCounts; visitDates: { first: string; last: string } | null }> {
    const missing = await findMissing(backup);
    const dates = missing.visits.map((v) => v.date).sort();
    return {
        counts: countMissing(missing),
        visitDates: dates.length > 0 ? { first: dates[0], last: dates[dates.length - 1] } : null,
    };
}

/** Add everything that is missing, and queue what Google doesn't have either. */
export async function restoreBackup(backup: BackupFile, google: GoogleContents): Promise<RestoreCounts> {
    const now = new Date();

    const missing = await db.transaction(
        "rw",
        [db.patients, db.appointments, db.dayNotes, db.visitTypes, db.quickNotes, db.calendarEvents, db.syncQueue],
        async () => {
            const found = await findMissing(backup);

            const queue = async (entity: SyncEntity, ids: Set<string>, pushIds: string[]) => {
                // A delete still waiting to be sent would undo the restore.
                await db.syncQueue
                    .filter((item) => item.entity === entity && ids.has(item.data.entityId))
                    .delete();
                await db.syncQueue.bulkAdd(
                    pushIds.map(
                        (entityId) =>
                            ({
                                type: "create",
                                entity,
                                data: { entityId },
                                timestamp: now,
                                retryCount: 0,
                                status: "pending",
                            }) as SyncQueueItem
                    )
                );
            };
            const queueForSheet = (entity: SyncEntity, ids: string[], inSheet?: Set<string>) =>
                queue(entity, new Set(ids), inSheet ? ids.filter((id) => !inSheet.has(id)) : []);

            await db.patients.bulkAdd(found.patients);
            await queueForSheet(
                "patient",
                found.patients.map((p) => p.id).filter((id) => id !== PERSONAL_PATIENT_ID),
                google.sheet?.patientIds
            );

            await db.dayNotes.bulkAdd(found.dayNotes);
            await queueForSheet("dayNote", found.dayNotes.map((n) => n.id), google.sheet?.dayNoteIds);

            await db.visitTypes.bulkAdd(found.visitTypes);
            await queueForSheet("visitType", found.visitTypes.map((t) => t.code), google.sheet?.visitTypeCodes);

            if (backup.quickNotes.length > 0 && (await db.quickNotes.count()) === 0) {
                await db.quickNotes.bulkAdd(backup.quickNotes);
            }

            const calendar = google.calendar;
            const eventIdOf = (id: string) => calendar?.eventIdByAppointmentId.get(id);
            await db.appointments.bulkAdd(
                found.visits.map((visit) => {
                    const eventId = eventIdOf(visit.id);
                    return {
                        ...visit,
                        calendarEventId: eventId,
                        syncStatus: eventId ? "synced" : calendar ? "pending" : "local",
                        updatedAt: now,
                    };
                })
            );
            const linked = found.visits.filter((v) => eventIdOf(v.id));
            if (calendar) {
                await db.calendarEvents.bulkPut(
                    linked.map((v) => ({
                        id: eventIdOf(v.id)!,
                        appointmentId: v.id,
                        googleEventId: eventIdOf(v.id)!,
                        calendarId: calendar.calendarId,
                        lastSyncedAt: now,
                    }))
                );
            }
            await queue(
                "appointment",
                new Set(found.visits.map((v) => v.id)),
                calendar ? found.visits.filter((v) => !eventIdOf(v.id)).map((v) => v.id) : []
            );

            return found;
        }
    );

    // Only after the restore is saved: sync may bring these back again.
    for (const patient of missing.patients) clearDeletedPatientId(patient.id);
    for (const visit of missing.visits) clearDeletedAppointmentId(visit.id);

    return countMissing(missing);
}
