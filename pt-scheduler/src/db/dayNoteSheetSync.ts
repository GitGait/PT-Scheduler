import { db } from "./schema";
import { quickNoteDB } from "./operations";
import { QUICK_NOTE_ID } from "../types";
import type { DayNote, QuickNote, SyncQueueItem } from "../types";

const SHEET_DAYNOTE_IDS_KEY_PREFIX = "ptScheduler.sheetDayNoteIds.";

export interface DayNoteSheetSyncResult {
    upserted: number;
    deleted: number;
}

/**
 * Reconcile local day notes against the current Google Sheets snapshot.
 * - Upserts all sheet notes locally.
 * - Deletes local notes that were previously tracked from this sheet but are now missing.
 * - Preserves IDs that still have unsynced local dayNote queue items.
 */
export async function reconcileDayNotesFromSheetSnapshot(
    spreadsheetId: string,
    sheetNotes: DayNote[]
): Promise<DayNoteSheetSyncResult> {
    const pendingDayNoteIds = await getPendingDayNoteSyncIds();
    for (const note of sheetNotes) {
        // Skip overwriting notes that have pending local changes
        if (pendingDayNoteIds.has(note.id)) {
            continue;
        }
        await db.dayNotes.put(note);
    }

    const currentSheetIds = new Set(
        sheetNotes.map((note) => note.id).filter(Boolean)
    );
    const previouslyTrackedIds = readTrackedSheetDayNoteIds(spreadsheetId);

    let deleted = 0;
    for (const noteId of previouslyTrackedIds) {
        if (currentSheetIds.has(noteId)) {
            continue;
        }
        if (pendingDayNoteIds.has(noteId)) {
            continue;
        }

        const existing = await db.dayNotes.get(noteId);
        if (!existing) {
            continue;
        }

        await db.dayNotes.delete(noteId);
        deleted += 1;
    }

    writeTrackedSheetDayNoteIds(spreadsheetId, currentSheetIds);
    return {
        upserted: sheetNotes.length,
        deleted,
    };
}

function readTrackedSheetDayNoteIds(spreadsheetId: string): Set<string> {
    if (typeof window === "undefined") {
        return new Set<string>();
    }

    const raw = window.localStorage.getItem(getSheetDayNoteIdsStorageKey(spreadsheetId));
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

function writeTrackedSheetDayNoteIds(spreadsheetId: string, ids: Set<string>): void {
    if (typeof window === "undefined") {
        return;
    }

    const serialized = JSON.stringify([...ids]);
    window.localStorage.setItem(getSheetDayNoteIdsStorageKey(spreadsheetId), serialized);
}

function getSheetDayNoteIdsStorageKey(spreadsheetId: string): string {
    return `${SHEET_DAYNOTE_IDS_KEY_PREFIX}${spreadsheetId}`;
}

async function getPendingDayNoteSyncIds(): Promise<Set<string>> {
    const items = await db.syncQueue.toArray();
    const pendingIds = new Set<string>();

    for (const item of items) {
        if (item.entity !== "dayNote") {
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

/**
 * Apply the quick note pulled from the "Quick Notes" sheet tab.
 * Last-write-wins on updatedAt, but never while a local edit is still queued
 * (pending or failed) — that edit will be pushed and win anyway.
 * Returns true when the local note changed.
 */
export async function reconcileQuickNoteFromSheet(remote: QuickNote): Promise<boolean> {
    const hasQueuedEdit = await db.syncQueue
        .filter(
            (item) =>
                item.entity === "quickNote" &&
                item.data.entityId === QUICK_NOTE_ID &&
                item.status !== "synced"
        )
        .count();
    if (hasQueuedEdit > 0) {
        return false;
    }

    const local = await quickNoteDB.get();
    if (local && local.updatedAt.getTime() >= remote.updatedAt.getTime()) {
        return false;
    }
    if (local && local.text === remote.text) {
        // Same text, just a newer stamp — adopt the stamp quietly.
        await quickNoteDB.put(remote);
        return false;
    }

    await quickNoteDB.put(remote);
    return true;
}
