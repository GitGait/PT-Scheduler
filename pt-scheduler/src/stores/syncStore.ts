import { create } from "zustand";
import { syncQueueDB } from "../db/operations";

const SYNC_CONFIG_STORAGE_KEY = "ptScheduler.syncConfig";

interface StoredSyncConfig {
    spreadsheetId: string;
    calendarId: string;
}

function loadStoredSyncConfig(): StoredSyncConfig {
    if (typeof window === "undefined") {
        return { spreadsheetId: "", calendarId: "" };
    }

    try {
        const raw = window.localStorage.getItem(SYNC_CONFIG_STORAGE_KEY);
        if (!raw) {
            return { spreadsheetId: "", calendarId: "" };
        }

        const parsed = JSON.parse(raw) as Partial<StoredSyncConfig>;
        return {
            spreadsheetId: typeof parsed.spreadsheetId === "string" ? parsed.spreadsheetId : "",
            calendarId: typeof parsed.calendarId === "string" ? parsed.calendarId : "",
        };
    } catch {
        return { spreadsheetId: "", calendarId: "" };
    }
}

function saveStoredSyncConfig(config: StoredSyncConfig): void {
    if (typeof window === "undefined") {
        return;
    }

    window.localStorage.setItem(SYNC_CONFIG_STORAGE_KEY, JSON.stringify(config));
}

interface SyncState {
    isOnline: boolean;
    isSyncing: boolean;
    /** How many sync operations are in flight (internal, not for UI) */
    _syncDepth: number;
    pendingCount: number;
    /** Queue items that stopped retrying and need the user's attention */
    failedCount: number;
    /** Most recent sync problem (shown in Settings); null when the last run was clean */
    lastSyncError: string | null;
    spreadsheetId: string;
    calendarId: string;
}

interface SyncActions {
    setOnline: (online: boolean) => void;
    /** Increment/decrement the sync counter; isSyncing is true while depth > 0 */
    beginSync: () => void;
    endSync: () => void;
    refreshPendingCount: () => Promise<void>;
    setSyncConfig: (config: StoredSyncConfig) => void;
    clearSyncConfig: () => void;
}

const initialSyncConfig = loadStoredSyncConfig();

export const useSyncStore = create<SyncState & SyncActions>((set) => ({
    isOnline: typeof navigator !== "undefined" ? navigator.onLine : true,
    isSyncing: false,
    _syncDepth: 0,
    pendingCount: 0,
    failedCount: 0,
    lastSyncError: null,
    spreadsheetId: initialSyncConfig.spreadsheetId,
    calendarId: initialSyncConfig.calendarId,

    setOnline: (online: boolean) => {
        set({ isOnline: online });
    },

    beginSync: () => {
        set((state) => {
            const next = state._syncDepth + 1;
            return { _syncDepth: next, isSyncing: true };
        });
    },

    endSync: () => {
        set((state) => {
            const next = Math.max(0, state._syncDepth - 1);
            return { _syncDepth: next, isSyncing: next > 0 };
        });
    },

    refreshPendingCount: async () => {
        try {
            const [count, failed] = await Promise.all([
                syncQueueDB.getPendingCount(),
                syncQueueDB.getFailedCount(),
            ]);
            set({ pendingCount: count, failedCount: failed });
        } catch {
            // Silently fail - not critical
        }
    },

    setSyncConfig: (config) => {
        const next = {
            spreadsheetId: config.spreadsheetId.trim(),
            calendarId: config.calendarId.trim(),
        };

        saveStoredSyncConfig(next);
        set(next);
    },

    clearSyncConfig: () => {
        const cleared = { spreadsheetId: "", calendarId: "" };
        saveStoredSyncConfig(cleared);
        set(cleared);
    },
}));

// Register online/offline listeners at module scope
if (typeof window !== "undefined") {
    window.addEventListener("online", () => {
        useSyncStore.getState().setOnline(true);
        // Refresh pending count when coming online
        useSyncStore.getState().refreshPendingCount();
    });

    window.addEventListener("offline", () => {
        useSyncStore.getState().setOnline(false);
    });
}
