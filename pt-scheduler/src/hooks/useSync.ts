/**
 * Sync hook for managing Google Sheets/Calendar synchronization.
 */

import { useEffect, useCallback, useRef, useState } from "react";
import { useSyncStore, usePatientStore } from "../stores";
import { isSignedIn, getAccessToken, AUTH_STATE_CHANGED_EVENT } from "../api/auth";
import {
    deletePatientsFromSheetByIds,
    fetchPatientSnapshotFromSheet,
    syncPatientToSheetByStatus,
    fetchDayNotesFromSheet,
    upsertDayNoteToSheet,
    deleteDayNotesFromSheetByIds,
    fetchVisitTypesFromSheet,
    upsertVisitTypeToSheet,
    deleteVisitTypesFromSheetByCodes,
    fetchQuickNoteFromSheet,
    upsertQuickNoteToSheet,
} from "../api/sheets";
import { toLocalIsoDate, toLocalTime } from "../utils/scheduling";
import {
    createCalendarEvent,
    updateCalendarEvent,
    deleteCalendarEvent,
    listCalendarEvents,
} from "../api/calendar";
import { db } from "../db/schema";
import { reconcilePatientsFromSheetSnapshot } from "../db/patientSheetSync";
import { reconcileDayNotesFromSheetSnapshot, reconcileQuickNoteFromSheet } from "../db/dayNoteSheetSync";
import { reconcileVisitTypesFromSheetSnapshot } from "../db/visitTypeSheetSync";
import { useVisitTypeStore } from "../stores/visitTypeStore";
import { syncQueueDB, getSyncRetryDelayMs, getDeletedPatientIds, getDeletedAppointmentIds, cleanExpiredDeletedAppointmentIds } from "../db/operations";
import type { CalendarSyncedEvent } from "../api/calendar";
import type { Appointment, AppointmentStatus, SyncQueueItem, VisitType } from "../types";
import { isPlausibleVisitTypeCode } from "../utils/visitTypeCodes";
import { PERSONAL_PATIENT_ID, parsePersonalCategory } from "../utils/personalEventColors";
import { undoValuesEqual } from "../stores/undoStore";

const MAX_BATCH_SIZE = 5;
const BATCH_DELAY_MS = 2500;
const MAX_RETRIES = 5;
const SHEETS_AUTO_SYNC_COOLDOWN_MS = 15 * 60 * 1000;
const APPOINTMENT_BACKFILL_COOLDOWN_MS = 5 * 60 * 1000;
const CALENDAR_POLL_INTERVAL_MS = 120000; // 2 minutes
const CALENDAR_LOOKBACK_DAYS = 30;
const CALENDAR_LOOKAHEAD_DAYS = 365;
const PAST_VISITS_RESTORE_DAYS = 730;
const CALENDAR_METADATA_KEYS = {
    appointmentId: "ptSchedulerAppointmentId",
    patientId: "ptSchedulerPatientId",
    patientName: "ptSchedulerPatientName",
    patientPhone: "ptSchedulerPatientPhone",
    patientAddress: "ptSchedulerPatientAddress",
    status: "ptSchedulerStatus",
    durationMinutes: "ptSchedulerDurationMinutes",
    visitType: "ptSchedulerVisitType",
    isPersonal: "ptSchedulerIsPersonal",
    personalCategory: "ptSchedulerPersonalCategory",
    personalTitle: "ptSchedulerPersonalTitle",
    personalAddress: "ptSchedulerPersonalAddress",
    chipNote: "ptSchedulerChipNote",
    chipNoteColor: "ptSchedulerChipNoteColor",
} as const;

export interface SyncConfig {
    spreadsheetId?: string;
    calendarId?: string;
}

const APPOINTMENTS_SYNCED_EVENT = "pt-scheduler:appointments-synced";
const DAY_NOTES_SYNCED_EVENT = "pt-scheduler:day-notes-synced";
export const VISIT_TYPES_SYNCED_EVENT = "pt-scheduler:visit-types-synced";
export const QUICK_NOTE_SYNCED_EVENT = "pt-scheduler:quick-note-synced";
export const REQUEST_SYNC_EVENT = "pt-scheduler:request-sync";
const LAST_SHEETS_SYNC_KEY_PREFIX = "ptScheduler.lastSheetsAutoSync.";
const PAST_VISITS_RESTORED_KEY_PREFIX = "ptScheduler.pastVisitsRestored.";
const LAST_APPOINTMENT_BACKFILL_KEY_PREFIX = "ptScheduler.lastCalendarBackfill.";

export function useSync(config: SyncConfig | null) {
    const { isOnline, isSyncing, pendingCount, refreshPendingCount } = useSyncStore();
    const { loadAll } = usePatientStore();
    const [lastSyncError, setLastSyncError] = useState<string | null>(null);

    // Mirror into the store so Settings can show it.
    useEffect(() => {
        useSyncStore.setState({ lastSyncError });
    }, [lastSyncError]);
    // The running queue pass, so a second caller waits for it instead of
    // racing ahead (a pull during an unfinished push reverts local edits).
    const queueRunPromiseRef = useRef<Promise<Set<string>> | null>(null);
    const calendarSyncLockRef = useRef(false);

    /**
     * Sync patients from Google Sheets to local database.
     */
    const syncPatientsFromSheets = useCallback(async (options?: { force?: boolean }) => {
        if (!config?.spreadsheetId || !isSignedIn()) return;

        try {
            if (!options?.force && !shouldRunAutoSheetsSync(config.spreadsheetId)) {
                return;
            }

            const snapshot = await fetchPatientSnapshotFromSheet(config.spreadsheetId);
            const result = await reconcilePatientsFromSheetSnapshot(config.spreadsheetId, snapshot.patients, {
                keepStatuses: snapshot.missingStatuses,
            });

            await loadAll();
            if (result.blockedDeletes > 0) {
                throw new Error(
                    `Your Google Sheet is missing ${result.blockedDeletes} patients at once, so they were kept in the app. Check the sheet. If you removed them on purpose, use Import Patients Now in Settings.`
                );
            }
            markSheetsAutoSyncRun(config.spreadsheetId);
            setLastSyncError(null);
        } catch (err) {
            console.error("Patient sync failed:", err);
            setLastSyncError(err instanceof Error ? err.message : "Sync failed");
        }
    }, [config?.spreadsheetId, loadAll]);

    /**
     * Sync day notes from Google Sheets to local database.
     */
    const syncDayNotesFromSheets = useCallback(async () => {
        if (!config?.spreadsheetId || !isSignedIn()) return;
        try {
            const sheetNotes = await fetchDayNotesFromSheet(config.spreadsheetId);
            // Tab missing or renamed: leave local day notes alone.
            if (sheetNotes === null) return;
            const result = await reconcileDayNotesFromSheetSnapshot(config.spreadsheetId, sheetNotes);
            if ((result.upserted > 0 || result.deleted > 0) && typeof window !== "undefined") {
                window.dispatchEvent(new Event(DAY_NOTES_SYNCED_EVENT));
            }
        } catch (err) {
            console.error("Day note sync failed:", err);
        }
    }, [config?.spreadsheetId]);

    /**
     * Sync the shared sidebar quick note from Google Sheets (last-write-wins).
     * `null` means the tab/row doesn't exist yet — leave the local note alone.
     */
    const syncQuickNoteFromSheets = useCallback(async () => {
        if (!config?.spreadsheetId || !isSignedIn()) return;
        try {
            const remote = await fetchQuickNoteFromSheet(config.spreadsheetId);
            if (remote === null) {
                return;
            }
            const changed = await reconcileQuickNoteFromSheet(remote);
            if (changed && typeof window !== "undefined") {
                window.dispatchEvent(new Event(QUICK_NOTE_SYNCED_EVENT));
            }
        } catch (err) {
            console.error("Quick note sync failed:", err);
        }
    }, [config?.spreadsheetId]);

    /**
     * Sync user-editable visit types from Google Sheets to the local database.
     *
     * No cooldown — the config table is tiny. A `null` snapshot means the tab
     * is absent or unreadable, and must short-circuit: passing `[]` to the
     * reconciler would delete every tracked row and wipe the setup everywhere.
     */
    const syncVisitTypesFromSheets = useCallback(async () => {
        if (!config?.spreadsheetId || !isSignedIn()) return;
        try {
            const sheetTypes = await fetchVisitTypesFromSheet(config.spreadsheetId);
            if (sheetTypes === null) {
                return;
            }
            const result = await reconcileVisitTypesFromSheetSnapshot(
                config.spreadsheetId,
                sheetTypes
            );
            if (result.upserted > 0 || result.deleted > 0) {
                await useVisitTypeStore.getState().loadAll();
                if (typeof window !== "undefined") {
                    window.dispatchEvent(new Event(VISIT_TYPES_SYNCED_EVENT));
                }
            }
        } catch (err) {
            console.error("Visit type sync failed:", err);
        }
    }, [config?.spreadsheetId]);

    /**
     * Sync appointments from Google Calendar to local database for cross-device visibility.
     */
    const syncAppointmentsFromCalendar = useCallback(async (skipIds?: Set<string>) => {
        if (!config?.calendarId || !isSignedIn()) return;

        // Prevent concurrent sync operations to avoid data inconsistency
        if (calendarSyncLockRef.current) {
            return;
        }
        calendarSyncLockRef.current = true;

        try {
            let importedAny = false;
            let importedPatientsAny = false;
            const deletedPatientIds = getDeletedPatientIds();

            // Clean expired deleted-appointment entries on the natural 2-min sync cadence
            cleanExpiredDeletedAppointmentIds();
            const deletedAppointmentIds = getDeletedAppointmentIds();
            const { timeMin, timeMax } = getCalendarSyncWindow();

            const events = await listCalendarEvents(
                config.calendarId,
                timeMin.toISOString(),
                timeMax.toISOString()
            );

            for (const event of events) {
                const start = new Date(event.startDateTime);
                const end = new Date(event.endDateTime);
                if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
                    continue;
                }

                const metadata = event.privateMetadata ?? {};

                const appointmentIdFromMetadata = metadata[CALENDAR_METADATA_KEYS.appointmentId];
                const appointmentId = appointmentIdFromMetadata || `gcal-${event.googleEventId}`;

                // Detect personal events from metadata
                const isPersonalEvent = metadata[CALENDAR_METADATA_KEYS.isPersonal] === "true";

                let patientId: string;
                if (isPersonalEvent) {
                    patientId = PERSONAL_PATIENT_ID;
                } else {
                    const patientName =
                        metadata[CALENDAR_METADATA_KEYS.patientName]?.trim() ||
                        extractPatientNameFromEventSummary(event.summary) ||
                        "Unknown Patient";
                    patientId =
                        metadata[CALENDAR_METADATA_KEYS.patientId] ??
                        (await resolvePatientIdFromEventSummary(event.summary)) ??
                        buildImportedPatientId(patientName, event.googleEventId);

                    const patientPhone = metadata[CALENDAR_METADATA_KEYS.patientPhone]?.trim() || "";
                    const patientAddress =
                        metadata[CALENDAR_METADATA_KEYS.patientAddress]?.trim() ||
                        event.location?.trim() ||
                        "";

                    const existingPatient = await db.patients.get(patientId);
                    if (patientId === PERSONAL_PATIENT_ID || deletedPatientIds.has(patientId)) {
                        // Personal events and deleted patients: skip patient upsert
                    } else if (!existingPatient) {
                        await db.patients.add({
                            id: patientId,
                            fullName: patientName,
                            nicknames: [],
                            phoneNumbers: patientPhone?.trim() ? [{ number: patientPhone.trim() }] : [],
                            alternateContacts: [],
                            address: patientAddress,
                            status: "active",
                            notes: `Imported from Google Calendar event ${event.googleEventId}`,
                            createdAt: new Date(),
                            updatedAt: new Date(),
                        });
                        importedPatientsAny = true;
                    } else {
                        const nextFullName =
                            existingPatient.fullName.trim() || patientName || "Unknown Patient";
                        const nextPhone = existingPatient.phoneNumbers[0]?.number?.trim() || patientPhone;
                        const nextAddress = existingPatient.address?.trim() || patientAddress;

                        if (
                            nextFullName !== existingPatient.fullName ||
                            nextPhone !== (existingPatient.phoneNumbers[0]?.number ?? "") ||
                            nextAddress !== existingPatient.address
                        ) {
                            await db.patients.update(existingPatient.id, {
                                fullName: nextFullName,
                                phoneNumbers: nextPhone?.trim()
                                    ? [{ number: nextPhone.trim() }, ...existingPatient.phoneNumbers.slice(1)]
                                    : existingPatient.phoneNumbers,
                                address: nextAddress,
                                updatedAt: new Date(),
                            });
                            importedPatientsAny = true;
                        }
                    }
                }

                const existing = await db.appointments.get(appointmentId);

                // Skip overwriting appointments with pending local changes.
                // These will be pushed to the calendar by processQueue; pulling
                // old calendar data here would revert the user's local edits.
                if (existing && (existing.syncStatus === "pending" || existing.syncStatus === "local")) {
                    continue;
                }

                // Skip appointments that were just pushed — Google Calendar
                // may not have propagated the update yet, so pulling now would
                // overwrite the local change with stale remote data.
                if (skipIds?.has(appointmentId)) {
                    continue;
                }

                // Skip appointments that were recently deleted locally —
                // Google Calendar may not have propagated the delete yet.
                if (deletedAppointmentIds.has(appointmentId)) {
                    continue;
                }

                const appointmentRecord = buildAppointmentRecord(event, appointmentId, patientId, existing);

                // Most pulls bring back exactly what is already here, so only
                // write (and later reload the schedule) for real changes.
                if (!existing) {
                    await db.appointments.add(appointmentRecord as unknown as Appointment);
                    importedAny = true;
                } else if (hasAppointmentChanges(existing, appointmentRecord)) {
                    await db.appointments.update(appointmentId, appointmentRecord);
                    importedAny = true;
                }

                const mapping = await db.calendarEvents.get(event.googleEventId);
                if (mapping?.appointmentId !== appointmentId || mapping.calendarId !== config.calendarId) {
                    await db.calendarEvents.put({
                        id: event.googleEventId,
                        appointmentId,
                        googleEventId: event.googleEventId,
                        calendarId: config.calendarId,
                        lastSyncedAt: new Date(),
                    });
                }
            }

            if (importedPatientsAny) {
                await loadAll();
            }

            // Check for deleted appointments: remove local appointments whose calendar events no longer exist
            const calendarEventIds = new Set(events.map((e) => e.googleEventId));
            const dateMin = toLocalIsoDate(timeMin);
            const dateMax = toLocalIsoDate(timeMax);

            // Get all local appointments in the sync date range that have a calendarEventId
            const localAppointments = await db.appointments
                .where("date")
                .between(dateMin, dateMax, true, true)
                .toArray();

            let deletedAny = false;
            const fiveMinutesAgo = new Date(Date.now() - 5 * 60_000);
            for (const appointment of localAppointments) {
                // Only check appointments that were synced to calendar
                if (!appointment.calendarEventId) {
                    continue;
                }

                // Skip appointments still being synced (not yet propagated to Google Calendar)
                if (appointment.syncStatus === "pending" || appointment.syncStatus === "local") {
                    continue;
                }

                // Skip recently updated appointments (Google Calendar API propagation delay)
                if (appointment.updatedAt > fiveMinutesAgo) {
                    continue;
                }

                // If the calendar event no longer exists, delete the local appointment
                if (!calendarEventIds.has(appointment.calendarEventId)) {
                    // Only trust "missing" for events that live in this calendar.
                    // After switching calendars, older visits are in the previous
                    // one and must stay.
                    const mapping = await db.calendarEvents.get(appointment.calendarEventId);
                    if (mapping?.calendarId !== config.calendarId) {
                        continue;
                    }
                    await db.appointments.delete(appointment.id);
                    await db.calendarEvents.where("appointmentId").equals(appointment.id).delete();
                    deletedAny = true;
                }
            }

            if ((importedAny || deletedAny) && typeof window !== "undefined") {
                window.dispatchEvent(new Event(APPOINTMENTS_SYNCED_EVENT));
            }
        } catch (err) {
            console.error("Appointment sync failed:", err);
            setLastSyncError(err instanceof Error ? err.message : "Appointment sync failed");
        } finally {
            calendarSyncLockRef.current = false;
        }
    }, [config?.calendarId, loadAll]);

    /**
     * One time per calendar: bring back past visits an earlier version removed
     * from this device when they turned 30 days old. Only adds app-made visits
     * that are missing here, and never creates patients.
     */
    const restorePastVisitsFromCalendar = useCallback(async () => {
        if (!config?.calendarId || !isSignedIn()) return;
        const doneKey = `${PAST_VISITS_RESTORED_KEY_PREFIX}${config.calendarId}`;
        if (window.localStorage.getItem(doneKey)) return;

        try {
            if ((await db.patients.count()) === 0) return; // not synced yet; try next time

            const { timeMin: timeMax } = getCalendarSyncWindow();
            const timeMin = new Date(timeMax);
            timeMin.setDate(timeMin.getDate() - PAST_VISITS_RESTORE_DAYS);
            const events = await listCalendarEvents(
                config.calendarId,
                timeMin.toISOString(),
                timeMax.toISOString()
            );
            const deletedPatientIds = getDeletedPatientIds();
            const deletedAppointmentIds = getDeletedAppointmentIds();

            let restored = 0;
            for (const event of events) {
                const appointmentId = event.privateMetadata[CALENDAR_METADATA_KEYS.appointmentId];
                let patientId: string | null = event.privateMetadata[CALENDAR_METADATA_KEYS.patientId] ?? null;
                if (!appointmentId || !patientId || deletedAppointmentIds.has(appointmentId)) continue;
                if (deletedPatientIds.has(patientId)) continue;
                if (patientId !== PERSONAL_PATIENT_ID && !(await db.patients.get(patientId))) {
                    patientId = await resolvePatientIdFromEventSummary(event.summary);
                    if (!patientId) continue;
                }
                if (await db.appointments.get(appointmentId)) continue;

                await db.appointments.add(
                    buildAppointmentRecord(event, appointmentId, patientId) as unknown as Appointment
                );
                await db.calendarEvents.put({
                    id: event.googleEventId,
                    appointmentId,
                    googleEventId: event.googleEventId,
                    calendarId: config.calendarId,
                    lastSyncedAt: new Date(),
                });
                restored += 1;
            }

            window.localStorage.setItem(doneKey, String(Date.now()));
            if (restored > 0) {
                console.info(`Restored ${restored} past visits from Google Calendar`);
                window.dispatchEvent(new Event(APPOINTMENTS_SYNCED_EVENT));
            }
        } catch (err) {
            console.error("Restoring past visits failed:", err);
        }
    }, [config?.calendarId]);

    const backfillLocalAppointmentsToCalendar = useCallback(async () => {
        if (!config?.calendarId || !isSignedIn()) return;
        if (!shouldRunAppointmentBackfill(config.calendarId)) return;

        // Share the calendar sync lock to prevent concurrent operations
        if (calendarSyncLockRef.current) return;
        calendarSyncLockRef.current = true;

        try {
            const { timeMin, timeMax } = getCalendarSyncWindow();

            const dateMin = toLocalIsoDate(timeMin);
            const dateMax = toLocalIsoDate(timeMax);
            const appointments = await db.appointments
                .where("date")
                .between(dateMin, dateMax, true, true)
                .toArray();

            let changedAny = false;
            for (const appointment of appointments) {
                const mappedEvent = await db.calendarEvents
                    .where("appointmentId")
                    .equals(appointment.id)
                    .first();
                const knownEventId = appointment.calendarEventId ?? mappedEvent?.googleEventId;

                if (knownEventId) {
                    // Only clear a stale "pending"/"local" flag when nothing for
                    // this appointment is still waiting in the queue. Marking a
                    // queued edit "synced" lets the calendar pull overwrite it
                    // with the old Google data, and the edit is lost.
                    const linkStale = appointment.calendarEventId !== knownEventId;
                    const statusStale =
                        appointment.syncStatus !== "synced" &&
                        !(await syncQueueDB.hasQueued("appointment", appointment.id));
                    if (linkStale || statusStale) {
                        await db.appointments.update(appointment.id, {
                            calendarEventId: knownEventId,
                            ...(statusStale ? { syncStatus: "synced" as const } : {}),
                            updatedAt: new Date(),
                        });
                        changedAny = true;
                    }
                    continue;
                }

                let patientName = "Unknown";
                let address: string | undefined;
                let patientPhone: string | undefined;

                if (appointment.patientId !== PERSONAL_PATIENT_ID) {
                    const patient = await db.patients.get(appointment.patientId);
                    patientName = patient?.fullName ?? "Unknown";
                    address = patient?.address;
                    patientPhone = patient?.phoneNumbers[0]?.number;
                }

                const eventId = await createCalendarEvent(
                    config.calendarId,
                    appointment,
                    patientName,
                    address,
                    patientPhone
                );

                await db.appointments.update(appointment.id, {
                    calendarEventId: eventId,
                    syncStatus: "synced",
                    updatedAt: new Date(),
                });

                await db.calendarEvents.put({
                    id: eventId,
                    appointmentId: appointment.id,
                    googleEventId: eventId,
                    calendarId: config.calendarId,
                    lastSyncedAt: new Date(),
                });

                changedAny = true;
            }

            markAppointmentBackfillRun(config.calendarId);

            if (changedAny && typeof window !== "undefined") {
                window.dispatchEvent(new Event(APPOINTMENTS_SYNCED_EVENT));
            }
        } catch (err) {
            console.error("Appointment backfill failed:", err);
            setLastSyncError(err instanceof Error ? err.message : "Appointment backfill failed");
        } finally {
            calendarSyncLockRef.current = false;
        }
    }, [config?.calendarId]);

    /**
     * Process the sync queue in batches.
     */
    const processQueue = useCallback(async (): Promise<Set<string>> => {
        if (!config || !isSignedIn() || !isOnline) return new Set<string>();
        // A pass is already running: wait for it rather than returning early,
        // so callers (full sync) never pull while a push is still in progress.
        if (queueRunPromiseRef.current) return queueRunPromiseRef.current;

        const runQueue = async (): Promise<Set<string>> => {
            const pushedAppointmentIds = new Set<string>();
            const attempted = new Set<number>();
            useSyncStore.getState().beginSync();
            setLastSyncError(null);

            const nextBatch = async () =>
                (await syncQueueDB.getPending())
                    .filter((item) => typeof item.id !== "number" || !attempted.has(item.id))
                    .slice(0, MAX_BATCH_SIZE);

            try {
                let items = await nextBatch();
                while (items.length > 0) {
                    for (const item of items) {
                        const queueItemId = typeof item.id === "number" ? item.id : undefined;
                        if (queueItemId !== undefined) attempted.add(queueItemId);

                        try {
                            await processSyncItem(item, config);
                            if (queueItemId !== undefined) {
                                await db.syncQueue.delete(queueItemId);
                            }
                            // Track appointment IDs that were successfully pushed
                            if (item.entity === "appointment" && item.data?.entityId) {
                                pushedAppointmentIds.add(item.data.entityId as string);
                            }
                        } catch (err) {
                            await handleSyncItemError(item, err);
                        }
                    }

                    items = await nextBatch();
                    if (items.length > 0) {
                        await new Promise<void>((resolve) => setTimeout(resolve, BATCH_DELAY_MS));
                    }
                }

                await refreshPendingCount();
                // Pushed visits got a new sync status and event ID in the database.
                if (pushedAppointmentIds.size > 0) {
                    window.dispatchEvent(new Event(APPOINTMENTS_SYNCED_EVENT));
                }
            } catch (err) {
                console.error("Queue processing failed:", err);
                setLastSyncError(err instanceof Error ? err.message : "Queue failed");
            } finally {
                useSyncStore.getState().endSync();
            }
            return pushedAppointmentIds;
        };

        const run = runQueue();
        queueRunPromiseRef.current = run;
        try {
            return await run;
        } finally {
            queueRunPromiseRef.current = null;
        }
    }, [config, isOnline, refreshPendingCount]);

    useEffect(() => {
        void refreshPendingCount();
    }, [refreshPendingCount]);

    useEffect(() => {
        if (!isOnline || !config) {
            return;
        }

        const runFullSync = async () => {
            if (!isSignedIn()) {
                return;
            }

            useSyncStore.getState().beginSync();
            try {
                // App start or back online: retry anything that gave up or is
                // sitting out a backoff wait from when the signal was bad.
                if ((await syncQueueDB.retryAll()) > 0) {
                    await refreshPendingCount();
                }

                // Push local changes first to avoid pull overwriting them.
                // Track which appointment IDs were pushed so we can skip them
                // during the pull — Google Calendar may return stale data if
                // the push hasn't propagated yet.
                let pushedIds: Set<string> | undefined;
                const pending = await syncQueueDB.getPendingCount();
                if (pending > 0) {
                    pushedIds = await processQueue();
                }

                await backfillLocalAppointmentsToCalendar();
                await syncPatientsFromSheets();
                await syncDayNotesFromSheets();
                await syncQuickNoteFromSheets();
                await syncVisitTypesFromSheets();
                await syncAppointmentsFromCalendar(pushedIds);
                await restorePastVisitsFromCalendar();
            } finally {
                useSyncStore.getState().endSync();
            }
        };

        const runFastSync = async (options?: { force?: boolean }) => {
            if (!isSignedIn()) {
                return;
            }

            useSyncStore.getState().beginSync();
            try {
                // Push local changes first so the calendar has current data
                // before we pull, preventing stale calendar data from
                // overwriting recent local edits.
                // Track which appointment IDs were pushed so we can skip them
                // during the immediate pull.
                let pushedIds: Set<string> | undefined;
                const pending = await syncQueueDB.getPendingCount();
                if (pending > 0) {
                    pushedIds = await processQueue();
                }

                await syncPatientsFromSheets(options?.force ? { force: true } : undefined);
                await syncDayNotesFromSheets();
                await syncQuickNoteFromSheets();
                await syncVisitTypesFromSheets();
                await syncAppointmentsFromCalendar(pushedIds);
            } finally {
                useSyncStore.getState().endSync();
            }
        };

        void runFullSync();

        const intervalId = window.setInterval(() => {
            if (document.hidden) return; // skip polling while tab is backgrounded
            void runFastSync();
        }, CALENDAR_POLL_INTERVAL_MS);

        const handleWindowFocus = () => {
            void runFastSync();
        };

        const handleVisibilityChange = () => {
            if (!document.hidden) {
                void runFastSync(); // resume with an immediate sync on return
            }
        };

        const handleRequestSync = () => {
            void runFastSync({ force: true });
        };

        // Sign-in often finishes after this effect's first sync was skipped
        // (cold start, or a session restored once the signal came back).
        let wasSignedIn = isSignedIn();
        const handleAuthStateChanged = () => {
            const signedInNow = isSignedIn();
            if (signedInNow && !wasSignedIn) {
                void runFullSync();
            }
            wasSignedIn = signedInNow;
        };

        window.addEventListener("focus", handleWindowFocus);
        document.addEventListener("visibilitychange", handleVisibilityChange);
        window.addEventListener(REQUEST_SYNC_EVENT, handleRequestSync);
        window.addEventListener(AUTH_STATE_CHANGED_EVENT, handleAuthStateChanged);

        return () => {
            window.clearInterval(intervalId);
            window.removeEventListener("focus", handleWindowFocus);
            document.removeEventListener("visibilitychange", handleVisibilityChange);
            window.removeEventListener(REQUEST_SYNC_EVENT, handleRequestSync);
            window.removeEventListener(AUTH_STATE_CHANGED_EVENT, handleAuthStateChanged);
        };
    }, [
        isOnline,
        config,
        backfillLocalAppointmentsToCalendar,
        syncPatientsFromSheets,
        syncDayNotesFromSheets,
        syncQuickNoteFromSheets,
        syncVisitTypesFromSheets,
        syncAppointmentsFromCalendar,
        restorePastVisitsFromCalendar,
        processQueue,
        refreshPendingCount,
    ]);

    useEffect(() => {
        if (isOnline && config && isSignedIn() && pendingCount > 0) {
            void processQueue();
        }
    }, [isOnline, config, pendingCount, processQueue]);

    return {
        isSyncing,
        lastSyncError,
        syncPatientsFromSheets,
        syncAppointmentsFromCalendar,
        processQueue,
    };
}

function getSheetsSyncStorageKey(spreadsheetId: string): string {
    return `${LAST_SHEETS_SYNC_KEY_PREFIX}${spreadsheetId}`;
}

function readLastSheetsAutoSyncAt(spreadsheetId: string): number {
    if (typeof window === "undefined") {
        return 0;
    }

    const raw = window.localStorage.getItem(getSheetsSyncStorageKey(spreadsheetId));
    if (!raw) {
        return 0;
    }

    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : 0;
}

function shouldRunAutoSheetsSync(spreadsheetId: string): boolean {
    const lastRun = readLastSheetsAutoSyncAt(spreadsheetId);
    return Date.now() - lastRun >= SHEETS_AUTO_SYNC_COOLDOWN_MS;
}

function markSheetsAutoSyncRun(spreadsheetId: string): void {
    if (typeof window === "undefined") {
        return;
    }

    window.localStorage.setItem(getSheetsSyncStorageKey(spreadsheetId), String(Date.now()));
}

function getAppointmentBackfillStorageKey(calendarId: string): string {
    return `${LAST_APPOINTMENT_BACKFILL_KEY_PREFIX}${calendarId}`;
}

function shouldRunAppointmentBackfill(calendarId: string): boolean {
    if (typeof window === "undefined") {
        return true;
    }

    const raw = window.localStorage.getItem(getAppointmentBackfillStorageKey(calendarId));
    if (!raw) {
        return true;
    }

    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
        return true;
    }

    return Date.now() - parsed >= APPOINTMENT_BACKFILL_COOLDOWN_MS;
}

function markAppointmentBackfillRun(calendarId: string): void {
    if (typeof window === "undefined") {
        return;
    }

    window.localStorage.setItem(getAppointmentBackfillStorageKey(calendarId), String(Date.now()));
}

function parseAppointmentStatus(value?: string): AppointmentStatus {
    if (value === "completed" || value === "cancelled" || value === "no-show" || value === "on-hold") {
        return value;
    }
    return "scheduled";
}

/**
 * Read a visit type off a Google Calendar event's private metadata.
 *
 * Shape check, not a whitelist: a PT26 appointment created on another device
 * would otherwise be nulled out when this device pulls it from the calendar.
 */
function parseVisitType(value?: string): VisitType {
    return isPlausibleVisitTypeCode(value) ? value : null;
}

function extractPatientNameFromEventSummary(summary: string): string | null {
    const candidate = summary.replace(/^PT:\s*/i, "").trim();
    return candidate || null;
}

function buildImportedPatientId(patientName: string, fallbackEventId: string): string {
    const slug = patientName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48);

    if (!slug) {
        return `gcal-patient-${fallbackEventId}`;
    }

    return `gcal-patient-${slug}`;
}

async function resolvePatientIdFromEventSummary(summary: string): Promise<string | null> {
    const normalizedSummary = summary.replace(/^PT:\s*/i, "").trim().toLowerCase();
    if (!normalizedSummary) {
        return null;
    }

    const patients = await db.patients.toArray();
    const patient = patients.find((p) => p.fullName.trim().toLowerCase() === normalizedSummary);
    return patient?.id ?? null;
}

function getEntityId(item: SyncQueueItem): string {
    return item.data.entityId;
}

/**
 * The date range a calendar pull covers. It must start and end on whole days:
 * the pull removes local visits (compared by date) that Google didn't return,
 * so a mid-day start would drop that morning's visits as they turn 30 days old.
 */
function getCalendarSyncWindow(): { timeMin: Date; timeMax: Date } {
    const timeMin = new Date();
    timeMin.setDate(timeMin.getDate() - CALENDAR_LOOKBACK_DAYS);
    timeMin.setHours(0, 0, 0, 0);
    const timeMax = new Date();
    timeMax.setDate(timeMax.getDate() + CALENDAR_LOOKAHEAD_DAYS);
    timeMax.setHours(23, 59, 59, 999);
    return { timeMin, timeMax };
}

/** Whether a pulled record differs from the local visit (its timestamp aside). */
function hasAppointmentChanges(existing: Appointment, pulled: Record<string, unknown>): boolean {
    return Object.entries(pulled).some(
        ([key, value]) => key !== "updatedAt" && !undoValuesEqual(existing[key as keyof Appointment], value)
    );
}

/** Turn a Google Calendar event into the local appointment fields. */
function buildAppointmentRecord(
    event: CalendarSyncedEvent,
    appointmentId: string,
    patientId: string,
    existing?: Appointment
): Record<string, unknown> {
    const metadata = event.privateMetadata ?? {};
    const isPersonalEvent = metadata[CALENDAR_METADATA_KEYS.isPersonal] === "true";
    const start = new Date(event.startDateTime);
    const end = new Date(event.endDateTime);
    const durationMinutes = Math.max(15, Math.round((end.getTime() - start.getTime()) / 60000));
    const appointmentDate = toLocalIsoDate(start);
    const appointmentStartTime = toLocalTime(start);
    const status = parseAppointmentStatus(metadata[CALENDAR_METADATA_KEYS.status]);
    const visitType = parseVisitType(metadata[CALENDAR_METADATA_KEYS.visitType]);

    // Parse chipNotes from calendar metadata — supports both
    // new JSON array format and old plain-string format.
    const rawChipNote = metadata[CALENDAR_METADATA_KEYS.chipNote];
    // An empty string means the note was deliberately cleared; an
    // absent key means the event predates chip-note metadata, so
    // local data still wins.
    const chipNoteCleared = rawChipNote === "";
    let chipNotes: string[] | undefined;
    if (rawChipNote) {
        try {
            const parsed: unknown = JSON.parse(rawChipNote);
            if (Array.isArray(parsed) && parsed.every((v): v is string => typeof v === "string")) {
                chipNotes = parsed;
            }
        } catch {
            // Legacy plain-string format
            chipNotes = [rawChipNote];
        }
    }
    // Fall back to existing local data
    if (!chipNotes?.length && !chipNoteCleared) {
        chipNotes = existing?.chipNotes ?? (existing?.chipNote ? [existing.chipNote] : undefined);
    }

    // Parse chipNoteColor from calendar metadata
    const rawChipNoteColor = metadata[CALENDAR_METADATA_KEYS.chipNoteColor];
    const chipNoteColorCleared = rawChipNoteColor === "";
    const chipNoteColor = chipNoteColorCleared
        ? undefined
        : rawChipNoteColor || existing?.chipNoteColor || undefined;

    const appointmentRecord: Record<string, unknown> = {
        id: appointmentId,
        patientId,
        date: appointmentDate,
        startTime: appointmentStartTime,
        duration: Number.isFinite(durationMinutes) ? durationMinutes : 60,
        status,
        visitType,
        syncStatus: "synced" as const,
        calendarEventId: event.googleEventId,
        notes: event.description,
        createdAt: existing?.createdAt ?? new Date(),
        updatedAt: new Date(),
    };

    // Only include chipNotes when they have values — passing
    // undefined to Dexie's .update() deletes the property. When the
    // remote explicitly cleared them, that deletion is what we want.
    if (chipNotes?.length) {
        appointmentRecord.chipNotes = chipNotes;
    } else if (chipNoteCleared) {
        appointmentRecord.chipNotes = undefined;
        appointmentRecord.chipNote = undefined;
    }
    if (chipNoteColor) {
        appointmentRecord.chipNoteColor = chipNoteColor;
    } else if (chipNoteColorCleared) {
        appointmentRecord.chipNoteColor = undefined;
    }

    if (isPersonalEvent) {
        appointmentRecord.personalCategory = parsePersonalCategory(
            metadata[CALENDAR_METADATA_KEYS.personalCategory]
        );
        appointmentRecord.title = metadata[CALENDAR_METADATA_KEYS.personalTitle] || event.summary || "";
        // Events saved by older versions lack this key; keep the local address then.
        const personalAddress = metadata[CALENDAR_METADATA_KEYS.personalAddress];
        if (personalAddress !== undefined) {
            appointmentRecord.address = personalAddress || undefined;
        }
    }

    return appointmentRecord;
}

/**
 * Process a single sync queue item.
 */
async function processSyncItem(item: SyncQueueItem, config: SyncConfig): Promise<void> {
    const token = await getAccessToken();
    if (!token) throw new Error("Not authenticated");

    const action = item.type;
    const entityId = getEntityId(item);

    switch (item.entity) {
        case "patient": {
            if (!config.spreadsheetId) {
                throw new Error("Spreadsheet ID not configured");
            }
            if ((action === "create" || action === "update") && entityId) {
                const patient = await db.patients.get(entityId);
                if (patient) {
                    await syncPatientToSheetByStatus(config.spreadsheetId, patient);
                }
            } else if (action === "delete" && entityId) {
                await deletePatientsFromSheetByIds(config.spreadsheetId, [entityId]);
            }
            break;
        }

        case "appointment": {
            if (!config.calendarId) {
                throw new Error("Calendar ID not configured");
            }
            if (!entityId) {
                return;
            }

            const appointment = await db.appointments.get(entityId);

            if (action === "create") {
                if (!appointment) return;
                let patientName = "Unknown";
                let address: string | undefined;
                let patientPhone: string | undefined;
                if (appointment.patientId !== PERSONAL_PATIENT_ID) {
                    const patient = await db.patients.get(appointment.patientId);
                    patientName = patient?.fullName ?? "Unknown";
                    address = patient?.address;
                    patientPhone = patient?.phoneNumbers[0]?.number;
                }
                const eventId = await createCalendarEvent(
                    config.calendarId,
                    appointment,
                    patientName,
                    address,
                    patientPhone
                );
                await db.appointments.update(appointment.id, {
                    calendarEventId: eventId,
                    syncStatus: "synced",
                    updatedAt: new Date(),
                });
                await db.calendarEvents.put({
                    id: eventId,
                    appointmentId: appointment.id,
                    googleEventId: eventId,
                    calendarId: config.calendarId,
                    lastSyncedAt: new Date(),
                });
            } else if (action === "update") {
                if (!appointment) return;
                let patientName = "Unknown";
                let address: string | undefined;
                let patientPhone: string | undefined;
                if (appointment.patientId !== PERSONAL_PATIENT_ID) {
                    const patient = await db.patients.get(appointment.patientId);
                    patientName = patient?.fullName ?? "Unknown";
                    address = patient?.address;
                    patientPhone = patient?.phoneNumbers[0]?.number;
                }
                const calEvent =
                    (appointment.calendarEventId
                        ? await db.calendarEvents.get(appointment.calendarEventId)
                        : undefined) ??
                    (await db.calendarEvents.where("appointmentId").equals(appointment.id).first());
                let eventFound = Boolean(calEvent?.googleEventId);
                if (calEvent?.googleEventId) {
                    try {
                        await updateCalendarEvent(
                            config.calendarId,
                            calEvent.googleEventId,
                            appointment,
                            patientName,
                            address,
                            patientPhone
                        );
                    } catch (err) {
                        // The event was made in a previously used calendar, so
                        // it isn't in this one yet: create it here instead.
                        const fromOtherCalendar = calEvent.calendarId !== config.calendarId;
                        const notFound = err instanceof Error && err.message.includes("(404)");
                        if (!fromOtherCalendar || !notFound) throw err;
                        eventFound = false;
                    }
                }
                if (calEvent?.googleEventId && eventFound) {
                    await db.appointments.update(appointment.id, {
                        syncStatus: "synced",
                        calendarEventId: calEvent.googleEventId,
                        updatedAt: new Date(),
                    });
                    await db.calendarEvents.put({
                        id: calEvent.googleEventId,
                        appointmentId: appointment.id,
                        googleEventId: calEvent.googleEventId,
                        calendarId: config.calendarId,
                        lastSyncedAt: new Date(),
                    });
                } else {
                    // If the event or its mapping is missing, recover by creating a new event.
                    const newEventId = await createCalendarEvent(
                        config.calendarId,
                        appointment,
                        patientName,
                        address,
                        patientPhone
                    );
                    await db.appointments.update(appointment.id, {
                        calendarEventId: newEventId,
                        syncStatus: "synced",
                        updatedAt: new Date(),
                    });
                    await db.calendarEvents.put({
                        id: newEventId,
                        appointmentId: appointment.id,
                        googleEventId: newEventId,
                        calendarId: config.calendarId,
                        lastSyncedAt: new Date(),
                    });
                }
            } else if (action === "delete") {
                const eventIdFromQueue = item.data.calendarEventId;
                const calEvent = entityId
                    ? await db.calendarEvents.where("appointmentId").equals(entityId).first()
                    : undefined;
                const eventId =
                    eventIdFromQueue ??
                    calEvent?.googleEventId ??
                    appointment?.calendarEventId;

                if (eventId) {
                    await deleteCalendarEvent(config.calendarId, eventId);
                    await db.calendarEvents.delete(eventId);
                }
                if (entityId) {
                    await db.calendarEvents.where("appointmentId").equals(entityId).delete();
                }
            }
            break;
        }

        case "dayNote": {
            if (!config.spreadsheetId) {
                throw new Error("Spreadsheet ID not configured");
            }
            if ((action === "create" || action === "update") && entityId) {
                const note = await db.dayNotes.get(entityId);
                if (note) {
                    await upsertDayNoteToSheet(config.spreadsheetId, note);
                }
            } else if (action === "delete" && entityId) {
                await deleteDayNotesFromSheetByIds(config.spreadsheetId, [entityId]);
            }
            break;
        }

        case "visitType": {
            if (!config.spreadsheetId) {
                throw new Error("Spreadsheet ID not configured");
            }
            // entityId is the visit type code (the table's primary key).
            if ((action === "create" || action === "update") && entityId) {
                const def = await db.visitTypes.get(entityId);
                if (def) {
                    await upsertVisitTypeToSheet(config.spreadsheetId, def);
                }
            } else if (action === "delete" && entityId) {
                await deleteVisitTypesFromSheetByCodes(config.spreadsheetId, [entityId]);
            }
            break;
        }

        case "quickNote": {
            if (!config.spreadsheetId) {
                throw new Error("Spreadsheet ID not configured");
            }
            if ((action === "create" || action === "update") && entityId) {
                const note = await db.quickNotes.get(entityId);
                if (note) {
                    await upsertQuickNoteToSheet(config.spreadsheetId, note);
                }
            }
            break;
        }

        default:
            break;
    }
}

/**
 * Handle sync item error with exponential backoff.
 */
async function handleSyncItemError(item: SyncQueueItem, error: unknown): Promise<void> {
    const queueItemId = typeof item.id === "number" ? item.id : undefined;
    if (queueItemId === undefined) {
        return;
    }

    const retryCount = (item.retryCount ?? 0) + 1;
    const lastError = error instanceof Error ? error.message : "Unknown error";

    // Bad signal, timeouts, rate limits, Google outages and expired sign-ins
    // fix themselves, so those items keep retrying instead of giving up.
    if (retryCount >= MAX_RETRIES && !isTransientSyncError(error)) {
        await db.syncQueue.update(queueItemId, {
            status: "failed",
            retryCount,
            lastError,
        });
    } else {
        await db.syncQueue.update(queueItemId, {
            status: "pending",
            retryCount,
            lastError,
            nextRetryAt: new Date(Date.now() + getSyncRetryDelayMs(retryCount)),
        });
    }
}

/**
 * Errors worth retrying forever: no connection, timeouts, sign-in expiry,
 * rate limits and server-side (5xx) failures. Anything else (a bad request,
 * a missing sheet) is counted toward MAX_RETRIES and then shown as failed.
 */
export function isTransientSyncError(error: unknown): boolean {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
    if (error instanceof TypeError) return true; // fetch() network failure
    if (error && typeof error === "object" && "status" in error) {
        const status = (error as { status: unknown }).status;
        if (typeof status === "number" && (status === 401 || status === 408 || status === 429 || status >= 500)) {
            return true;
        }
    }
    const message = error instanceof Error ? error.message : String(error);
    return /not authenticated|timed out|network|failed to fetch|load failed|rate limit|quota|\((401|408|429|5\d\d)\)|backend error|internal error|unavailable/i.test(
        message
    );
}
