import { useRef, useState } from "react";
import { format } from "date-fns";
import { Download, Upload } from "lucide-react";
import { Card, CardHeader } from "../ui/Card";
import { Button } from "../ui/Button";
import { usePatientStore, useSyncStore } from "../../stores";
import { useVisitTypeStore } from "../../stores/visitTypeStore";
import { isSignedIn } from "../../api/auth";
import { listCalendarEvents } from "../../api/calendar";
import {
    fetchDayNotesFromSheet,
    fetchPatientSnapshotFromSheet,
    fetchVisitTypesFromSheet,
} from "../../api/sheets";
import {
    createBackup,
    parseBackup,
    previewRestore,
    restoreBackup,
    type GoogleContents,
    type RestoreCounts,
} from "../../db/backup";
import { QUICK_NOTE_SYNCED_EVENT, REQUEST_SYNC_EVENT } from "../../hooks/useSync";
import { isHomeBaseConfigured, setHomeBase, todayIso } from "../../utils/scheduling";

const LAST_BACKUP_KEY = "ptScheduler.lastBackupAt";

function describeCounts(counts: RestoreCounts): string {
    const parts: [number, string][] = [
        [counts.patients, "patient"],
        [counts.visits, "visit"],
        [counts.dayNotes, "day note"],
        [counts.visitTypes, "visit type"],
    ];
    return parts
        .filter(([count]) => count > 0)
        .map(([count, word]) => `${count} ${word}${count === 1 ? "" : "s"}`)
        .join(", ");
}

/** Save a file: the share sheet on phones that allow it, otherwise a download. */
async function saveFile(file: File): Promise<"saved" | "cancelled"> {
    const isTouch = window.matchMedia?.("(pointer: coarse)").matches ?? false;
    if (isTouch && navigator.canShare?.({ files: [file] })) {
        try {
            await navigator.share({ files: [file] });
            return "saved";
        } catch (err) {
            if (err instanceof Error && err.name === "AbortError") return "cancelled";
            // Sharing was refused; download it instead.
        }
    }
    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url;
    link.download = file.name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return "saved";
}

/** Look up what Google already has, so a restore never pushes over newer data. */
async function readGoogleContents(
    spreadsheetId: string,
    calendarId: string,
    visitDates: { first: string; last: string } | null
): Promise<GoogleContents> {
    let sheet: GoogleContents["sheet"] = null;
    if (spreadsheetId) {
        const [snapshot, dayNotes, visitTypes] = await Promise.all([
            fetchPatientSnapshotFromSheet(spreadsheetId),
            fetchDayNotesFromSheet(spreadsheetId),
            fetchVisitTypesFromSheet(spreadsheetId),
        ]);
        sheet = {
            patientIds: new Set(snapshot.patients.map((p) => p.id)),
            dayNoteIds: new Set((dayNotes ?? []).map((n) => n.id)),
            visitTypeCodes: new Set((visitTypes ?? []).map((t) => t.code)),
        };
    }

    let calendar: GoogleContents["calendar"] = null;
    if (calendarId) {
        // A visit may have been moved in Google since the backup, so look past
        // the backup's own dates as well.
        const from = new Date(`${visitDates?.first ?? todayIso()}T00:00:00`);
        const to = new Date(`${visitDates?.last ?? todayIso()}T23:59:59`);
        from.setDate(from.getDate() - 60);
        to.setDate(to.getDate() + 60);
        const events = visitDates ? await listCalendarEvents(calendarId, from.toISOString(), to.toISOString()) : [];
        calendar = {
            calendarId,
            eventIdByAppointmentId: new Map(
                events.map((e) => [
                    e.privateMetadata.ptSchedulerAppointmentId || `gcal-${e.googleEventId}`,
                    e.googleEventId,
                ])
            ),
        };
    }
    return { sheet, calendar };
}

export function BackupSettingsCard() {
    const { spreadsheetId, calendarId, setSyncConfig, refreshPendingCount } = useSyncStore();
    const { loadAll } = usePatientStore();
    const fileInputRef = useRef<HTMLInputElement>(null);
    const [busy, setBusy] = useState<"backup" | "restore" | null>(null);
    const [message, setMessage] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [lastBackupAt, setLastBackupAt] = useState(() => localStorage.getItem(LAST_BACKUP_KEY));

    const run = async (kind: "backup" | "restore", task: () => Promise<string | null>) => {
        setBusy(kind);
        setMessage(null);
        setError(null);
        try {
            setMessage(await task());
        } catch (err) {
            setError(err instanceof Error ? err.message : "Something went wrong.");
        } finally {
            setBusy(null);
        }
    };

    const handleBackup = () =>
        run("backup", async () => {
            const backup = await createBackup({ spreadsheetId, calendarId });
            const file = new File([JSON.stringify(backup)], `pt-scheduler-backup-${todayIso()}.json`, {
                type: "application/json",
            });
            if ((await saveFile(file)) === "cancelled") return null;
            const now = new Date().toISOString();
            localStorage.setItem(LAST_BACKUP_KEY, now);
            setLastBackupAt(now);
            return `Backed up ${backup.patients.length} patients and ${backup.appointments.length} visits.`;
        });

    const handleRestore = (file: File) =>
        run("restore", async () => {
            const backup = parseBackup(await file.text());
            const { settings } = backup;
            if (!isHomeBaseConfigured() && settings.homeBase.address) {
                setHomeBase(settings.homeBase);
            }
            // A new device: connect it first, since Google may have newer data.
            if (!spreadsheetId && !calendarId && (settings.spreadsheetId || settings.calendarId)) {
                setSyncConfig(settings);
                return "Your Google sync settings are back. Sign in to Google above if needed, let it sync, then choose this file again to add anything still missing.";
            }

            const { counts, visitDates } = await previewRestore(backup);
            const summary = describeCounts(counts);
            if (!summary) return "Everything in that backup is already in the app.";
            if ((spreadsheetId || calendarId) && !isSignedIn()) {
                throw new Error("Sign in to Google first, so the restore can check what is already there.");
            }
            const confirmed = window.confirm(
                `This backup from ${format(backup.exportedAt, "MMM d, yyyy")} has ${summary} not in the app now.\n\n` +
                    `Add them back? This includes anything you deleted on purpose since then. Nothing in the app now is changed or removed.`
            );
            if (!confirmed) return null;

            const google = await readGoogleContents(spreadsheetId, calendarId, visitDates);
            const added = await restoreBackup(backup, google);

            await Promise.all([loadAll(), useVisitTypeStore.getState().loadAll(), refreshPendingCount()]);
            window.dispatchEvent(new Event(QUICK_NOTE_SYNCED_EVENT));
            window.dispatchEvent(new Event(REQUEST_SYNC_EVENT));
            return `Added back ${describeCounts(added) || "nothing; it was all here already"}.`;
        });

    return (
        <Card className="mb-4">
            <CardHeader
                title="Backup"
                subtitle={
                    lastBackupAt
                        ? `Last backup on this device: ${format(new Date(lastBackupAt), "MMM d, yyyy h:mm a")}`
                        : "No backup made on this device yet"
                }
            />
            <p className="text-sm text-[var(--color-text-secondary)] mb-3">
                Saves all patients, visits and notes in one file. The file isn't password protected and has patient
                information in it, so keep it somewhere private. Restoring only adds back what's missing.
            </p>
            <div className="flex gap-2 flex-wrap">
                <Button size="sm" variant="primary" onClick={() => void handleBackup()} disabled={busy !== null}>
                    <Download className="w-4 h-4 mr-1" />
                    {busy === "backup" ? "Backing up..." : "Back Up Now"}
                </Button>
                <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={busy !== null}
                >
                    <Upload className="w-4 h-4 mr-1" />
                    {busy === "restore" ? "Restoring..." : "Restore from File"}
                </Button>
                <input
                    ref={fileInputRef}
                    type="file"
                    accept=".json,application/json"
                    aria-label="Backup file"
                    className="hidden"
                    onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = ""; // so the same file can be chosen again
                        if (file) void handleRestore(file);
                    }}
                />
            </div>
            {message && <p className="mt-3 text-sm text-[var(--color-event-green)]">{message}</p>}
            {error && <p role="alert" className="mt-3 text-sm text-[var(--color-event-red)]">{error}</p>}
        </Card>
    );
}
