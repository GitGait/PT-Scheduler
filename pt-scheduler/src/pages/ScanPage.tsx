import { useState, useCallback, useEffect, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "../components/ui/Button";
import { Card } from "../components/ui/Card";
import { processScreenshotFile } from "../api/ocr";
import { geocodeAddress } from "../api/geocode";
import { matchPatient, normalizeNameForMatch, type MatchCandidate, type MatchTier } from "../utils/matching";
import { usePatientStore, useAppointmentStore, useScheduleStore } from "../stores";
import { runWithoutUndo } from "../stores/undoStore";
import { appointmentDB } from "../db/operations";
import type { BuiltInVisitTypeCode, ExtractedAppointment, Patient, VisitType } from "../types";
import {
    isPlausibleVisitTypeCode,
    normalizeVisitType,
    parseVisitTypeAndName,
} from "../utils/visitTypeCodes";
import { useVisitTypes } from "../utils/visitTypeColors";
import {
    Upload,
    Check,
    X,
    AlertCircle,
    Camera,
    FileText,
    UserPlus,
    Calendar,
    Pencil,
    SkipForward,
    Undo2,
} from "lucide-react";
import { startOfWeek, addDays, format } from "date-fns";

interface OCRResult extends ExtractedAppointment {
    matchedPatientId?: string;
    matchedPatientName?: string;
    tier: MatchTier;
    confidence: number;
    confirmed: boolean;
    alternatives: { id: string; name: string; confidence: number }[];
    isMatching: boolean;
    /** Left out of the import by the user. */
    skipped?: boolean;
    /** Import even though the patient already has a visit that day. */
    importDuplicate?: boolean;
}

/** Key for "this patient already has a visit on this date". */
function visitKey(patientId: string, date: string): string {
    return `${patientId}|${date}`;
}

import { getHomeBase, calculateMilesBetweenCoordinates } from "../utils/scheduling";
const SLOT_MINUTES = 15;

// Behavioural contract: NOMNC scans route to the NOMNC flow rather than the
// regular import. Typed as a built-in code so a typo is a build error.
const NOMNC_CODE: BuiltInVisitTypeCode = "NOMNC";

function minutesToTimeString(totalMinutes: number): string {
    const bounded = Math.max(0, Math.min(23 * 60 + 59, totalMinutes));
    const hours = Math.floor(bounded / 60);
    const minutes = bounded % 60;
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

export function ScanPage() {
    const navigate = useNavigate();
    const { patients, loadAll: loadPatients, add: addPatient, reactivate } = usePatientStore();
    const visitTypes = useVisitTypes();
    const { create: createAppointment, update: updateAppointment } = useAppointmentStore();

    const [isDragging, setIsDragging] = useState(false);
    const [isProcessing, setIsProcessing] = useState(false);
    const [results, setResults] = useState<OCRResult[]>([]);
    const [error, setError] = useState<string | null>(null);
    const [isImporting, setIsImporting] = useState(false);
    const [importSuccess, setImportSuccess] = useState<number | null>(null);
    const [importRouteMessage, setImportRouteMessage] = useState<string | null>(null);
    // Off by default: re-ordering replaces the scanned times with a 9:00 start.
    const [reorderByRoute, setReorderByRoute] = useState(false);
    // Start time of each matched patient's existing visit, keyed by visitKey.
    const [existingVisitTimes, setExistingVisitTimes] = useState<Record<string, string>>({});

    // Target week picker — defaults to next Monday
    const getNextMonday = () => {
        const today = new Date();
        const nextMon = startOfWeek(addDays(today, 7), { weekStartsOn: 1 });
        return format(nextMon, "yyyy-MM-dd");
    };
    const getThisMonday = () => {
        const today = new Date();
        return format(startOfWeek(today, { weekStartsOn: 1 }), "yyyy-MM-dd");
    };
    const [targetWeek, setTargetWeek] = useState(getNextMonday);
    const [weekMode, setWeekMode] = useState<"this" | "next" | "custom">("next");

    const targetWeekEnd = format(addDays(new Date(targetWeek + "T00:00:00"), 6), "yyyy-MM-dd");
    const targetWeekLabel = `${format(new Date(targetWeek + "T00:00:00"), "EEE MMM d")} – ${format(new Date(targetWeekEnd + "T00:00:00"), "EEE MMM d")}`;

    const handleWeekMode = (mode: "this" | "next" | "custom") => {
        setWeekMode(mode);
        if (mode === "this") setTargetWeek(getThisMonday());
        else if (mode === "next") setTargetWeek(getNextMonday());
    };

    useEffect(() => {
        loadPatients();
    }, [loadPatients]);

    // Re-scanning the same week used to import every visit a second time.
    // Look up each matched patient's existing visits so the review can flag them.
    const matchedPatientIdsKey = useMemo(
        () => [...new Set(results.map((r) => r.matchedPatientId).filter((id): id is string => Boolean(id)))].sort().join(","),
        [results]
    );
    useEffect(() => {
        if (!matchedPatientIdsKey) {
            setExistingVisitTimes({});
            return;
        }
        let cancelled = false;
        void (async () => {
            const next: Record<string, string> = {};
            for (const patientId of matchedPatientIdsKey.split(",")) {
                try {
                    const visits = await appointmentDB.byPatient(patientId);
                    for (const visit of visits) {
                        if (visit.status === "cancelled") continue;
                        const key = visitKey(patientId, visit.date);
                        if (!next[key] || visit.startTime < next[key]) next[key] = visit.startTime;
                    }
                } catch {
                    // Unknown is treated as "no existing visit".
                }
            }
            if (!cancelled) setExistingVisitTimes(next);
        })();
        return () => {
            cancelled = true;
        };
    }, [matchedPatientIdsKey, importSuccess]);

    const existingVisitTimeFor = (result: OCRResult): string | undefined =>
        result.matchedPatientId ? existingVisitTimes[visitKey(result.matchedPatientId, result.date)] : undefined;

    const patientCandidates: MatchCandidate[] = useMemo(() => patients.map((p) => ({
        id: p.id,
        fullName: p.fullName,
        nicknames: p.nicknames,
    })), [patients]);

    const resolveHomeCoordinates = useCallback(async () => {
        const homeBase = getHomeBase();

        // Use stored coordinates if available
        if (homeBase.lat !== 0 && homeBase.lng !== 0) {
            return { lat: homeBase.lat, lng: homeBase.lng };
        }

        // Try to geocode if we have an address
        if (homeBase.address) {
            try {
                const result = await geocodeAddress(homeBase.address);
                if (Number.isFinite(result.lat) && Number.isFinite(result.lng)) {
                    return { lat: result.lat, lng: result.lng };
                }
            } catch {
                // Fall back to stored coordinates.
            }
        }

        return { lat: homeBase.lat, lng: homeBase.lng };
    }, []);

    const resolvePatientCoordinates = useCallback(
        async (
            patient: Patient,
            cache: Map<string, { lat: number; lng: number } | null>
        ): Promise<{ lat: number; lng: number } | null> => {
            const cached = cache.get(patient.id);
            if (cached !== undefined) {
                return cached;
            }

            if (patient.lat !== undefined && patient.lng !== undefined) {
                const coords = { lat: patient.lat, lng: patient.lng };
                cache.set(patient.id, coords);
                return coords;
            }

            if (!patient.address?.trim()) {
                cache.set(patient.id, null);
                return null;
            }

            try {
                const result = await geocodeAddress(patient.address);
                if (Number.isFinite(result.lat) && Number.isFinite(result.lng)) {
                    const coords = { lat: result.lat, lng: result.lng };
                    cache.set(patient.id, coords);
                    return coords;
                }
            } catch {
                // Leave as unresolved.
            }

            cache.set(patient.id, null);
            return null;
        },
        []
    );

    const optimizeImportedAppointments = useCallback(
        async (
            importedAppointments: Array<{
                appointmentId: string;
                patientId: string;
                date: string;
                startTime: string;
                duration: number;
            }>
        ): Promise<{ optimizedDays: number; unresolvedStops: number }> => {
            if (importedAppointments.length < 2) {
                return { optimizedDays: 0, unresolvedStops: 0 };
            }

            const homeCoords = await resolveHomeCoordinates();
            const byDate = new Map<
                string,
                Array<{
                    appointmentId: string;
                    patientId: string;
                    date: string;
                    startTime: string;
                    duration: number;
                }>
            >();

            for (const item of importedAppointments) {
                const existing = byDate.get(item.date) ?? [];
                existing.push(item);
                byDate.set(item.date, existing);
            }

            let optimizedDays = 0;
            let unresolvedStops = 0;
            const patientById = new Map(patients.map((patient) => [patient.id, patient]));
            const coordinateCache = new Map<string, { lat: number; lng: number } | null>();

            for (const [date, dayItems] of byDate.entries()) {
                if (dayItems.length < 2) {
                    continue;
                }

                // Start optimized routes at 9:00 AM
                const OPTIMIZE_START_MINUTES = 9 * 60;
                const dayStartMinutes = OPTIMIZE_START_MINUTES;

                const withDistance: Array<{
                    item: (typeof dayItems)[number];
                    distance: number;
                }> = [];
                const withoutDistance: typeof dayItems = [];

                for (const item of dayItems) {
                    const patient = patientById.get(item.patientId);
                    if (!patient) {
                        withoutDistance.push(item);
                        unresolvedStops += 1;
                        continue;
                    }

                    const coords = await resolvePatientCoordinates(patient, coordinateCache);
                    if (!coords) {
                        withoutDistance.push(item);
                        unresolvedStops += 1;
                        continue;
                    }

                    withDistance.push({
                        item,
                        distance: calculateMilesBetweenCoordinates(homeCoords, coords),
                    });
                }

                const orderedWithDistance = [...withDistance].sort((a, b) => {
                    if (b.distance !== a.distance) {
                        return b.distance - a.distance;
                    }
                    return a.item.startTime.localeCompare(b.item.startTime);
                });
                const orderedWithoutDistance = [...withoutDistance].sort((a, b) =>
                    a.startTime.localeCompare(b.startTime)
                );
                const ordered = [
                    ...orderedWithDistance.map((entry) => entry.item),
                    ...orderedWithoutDistance,
                ];

                let nextStartMinutes =
                    Math.max(0, Math.round(dayStartMinutes / SLOT_MINUTES) * SLOT_MINUTES);
                let changedAny = false;

                for (const item of ordered) {
                    const snappedStartMinutes = Math.max(
                        0,
                        Math.round(nextStartMinutes / SLOT_MINUTES) * SLOT_MINUTES
                    );
                    const nextStartTime = minutesToTimeString(snappedStartMinutes);

                    if (item.startTime !== nextStartTime) {
                        await updateAppointment(item.appointmentId, {
                            date,
                            startTime: nextStartTime,
                        });
                        changedAny = true;
                    }

                    nextStartMinutes = snappedStartMinutes + item.duration;
                }

                if (changedAny) {
                    optimizedDays += 1;
                }
            }

            return { optimizedDays, unresolvedStops };
        },
        [patients, resolveHomeCoordinates, resolvePatientCoordinates, updateAppointment]
    );

    const runMatchingForResult = useCallback(
        async (result: OCRResult, index: number) => {
            setResults((prev) =>
                prev.map((r, i) => (i === index ? { ...r, isMatching: true } : r))
            );

            try {
                const matchResult = await matchPatient(result.rawName, patientCandidates);

                setResults((prev) =>
                    prev.map((r, i) =>
                        i === index
                            ? {
                                  ...r,
                                  matchedPatientId: matchResult.candidate?.id,
                                  matchedPatientName: matchResult.candidate?.fullName,
                                  tier: matchResult.tier,
                                  confidence: matchResult.confidence,
                                  confirmed: matchResult.tier === "auto",
                                  alternatives: matchResult.alternatives.map((alt) => ({
                                      id: alt.candidate.id,
                                      name: alt.candidate.fullName,
                                      confidence: alt.confidence,
                                  })),
                                  isMatching: false,
                              }
                            : r
                    )
                );
            } catch {
                setResults((prev) =>
                    prev.map((r, i) =>
                        i === index
                            ? {
                                  ...r,
                                  tier: "manual",
                                  confidence: 0,
                                  isMatching: false,
                              }
                            : r
                    )
                );
            }
        },
        [patientCandidates]
    );

    // Sent to the OCR prompt to sharpen code extraction. Hidden types are
    // included: "hidden" means "not in my dropdown", not "never in my schedule".
    const ocrVisitTypeCodes = useMemo(
        () =>
            [...new Set(visitTypes.map((c) => c.code).filter((c): c is string => c !== null))].sort(),
        [visitTypes]
    );

    const handleFile = useCallback(
        async (file: File) => {
            if (!file.type.startsWith("image/")) {
                setError("Please upload an image file");
                return;
            }

            setIsProcessing(true);
            setError(null);
            setResults([]);
            setImportSuccess(null);
            setImportRouteMessage(null);

            try {
                const response = await processScreenshotFile(file, targetWeek, ocrVisitTypeCodes);
                const newResults: OCRResult[] = response.appointments.map((apt) => {
                    const normalized = parseVisitTypeAndName({
                        rawName: apt.rawName,
                        visitType: apt.visitType,
                    });

                    return {
                        ...apt,
                        rawName: normalized.rawName,
                        visitType: normalized.visitType,
                        tier: "manual" as MatchTier,
                        confidence: 0,
                        confirmed: false,
                        alternatives: [],
                        isMatching: true,
                    };
                });

                setResults(newResults);
                if (response.skippedRows > 0) {
                    setError(
                        `${response.skippedRows} row${response.skippedRows === 1 ? "" : "s"} couldn't be read (no clear name or date). Check the screenshot and add ${response.skippedRows === 1 ? "it" : "them"} by hand.`
                    );
                }

                // Run matching for each result
                for (let i = 0; i < newResults.length; i++) {
                    await runMatchingForResult(newResults[i], i);
                }
            } catch (err) {
                setError(err instanceof Error ? err.message : "OCR processing failed");
            } finally {
                setIsProcessing(false);
            }
        },
        [runMatchingForResult, targetWeek, ocrVisitTypeCodes]
    );

    const handleDrop = useCallback(
        (e: React.DragEvent) => {
            e.preventDefault();
            setIsDragging(false);
            const file = e.dataTransfer.files[0];
            if (file) handleFile(file);
        },
        [handleFile]
    );

    const handleFileInput = useCallback(
        (e: React.ChangeEvent<HTMLInputElement>) => {
            const file = e.target.files?.[0];
            if (file) handleFile(file);
        },
        [handleFile]
    );

    const handleConfirm = (index: number) => {
        setResults((prev) =>
            prev.map((r, i) => (i === index ? { ...r, confirmed: true } : r))
        );
    };

    const handleReject = (index: number) => {
        setResults((prev) =>
            prev.map((r, i) =>
                i === index
                    ? { ...r, confirmed: false, matchedPatientId: undefined, matchedPatientName: undefined }
                    : r
            )
        );
    };

    // Re-open a confirmed (or auto) match so a different patient can be picked.
    const handleChangeMatch = (index: number) => {
        setResults((prev) =>
            prev.map((r, i) => (i === index ? { ...r, confirmed: false, skipped: false } : r))
        );
    };

    const handleSetSkipped = (index: number, skipped: boolean) => {
        setResults((prev) =>
            prev.map((r, i) =>
                i === index
                    ? { ...r, skipped, confirmed: !skipped && r.tier === "auto" && Boolean(r.matchedPatientId) }
                    : r
            )
        );
    };

    const handleSelectPatient = (index: number, patientId: string, patientName: string) => {
        setResults((prev) =>
            prev.map((r, i) =>
                i === index
                    ? {
                          ...r,
                          matchedPatientId: patientId,
                          matchedPatientName: patientName,
                          confirmed: true,
                          tier: "confirm" as MatchTier,
                          confidence: 100,
                      }
                    : r
            )
        );
    };

    const handleImportConfirmed = async () => {
        const confirmedResults = results.filter((r) => r.confirmed && !r.skipped);
        const regularResults = confirmedResults.filter(
            (r) => normalizeVisitType(r.visitType) !== NOMNC_CODE
        );
        const nomncResults = confirmedResults.filter(
            (r) => normalizeVisitType(r.visitType) === NOMNC_CODE
        );

        if (confirmedResults.length === 0) {
            setError("No confirmed appointments to import.");
            return;
        }

        setIsImporting(true);
        setError(null);

        let skippedDuplicates = 0;
        const importedAppointments: Array<{
            appointmentId: string;
            patientId: string;
            date: string;
            startTime: string;
            duration: number;
        }> = [];

        try {
            // A bulk import is one intent, not N undoable gestures — suppress
            // recording for the whole write pass rather than stacking 40 entries.
            const optimization = await runWithoutUndo(async () => {
            // Auto-reactivate any matched patient that is currently non-active
            // (e.g. a returning patient picked up from the discharged list).
            const reactivatedIds = new Set<string>();
            for (const result of confirmedResults) {
                const pid = result.matchedPatientId;
                if (!pid || reactivatedIds.has(pid)) continue;
                const existing = patients.find((p) => p.id === pid);
                if (existing && existing.status !== "active") {
                    await reactivate(pid);
                    reactivatedIds.add(pid);
                }
            }

            const importedMap = new Map<string, string>();
            // One person scanned across several visits is still one profile.
            // Scoped to this import run only — matching against patients that
            // already exist is matchPatient's job, not this map's.
            const createdPatientIdsByName = new Map<string, string>();

            for (const result of regularResults) {
                let patientId = result.matchedPatientId;

                if (patientId && !result.importDuplicate) {
                    const key = visitKey(patientId, result.date);
                    // Already on the schedule, or a second read of the same
                    // visit in this scan.
                    if (existingVisitTimes[key] || importedMap.has(`${patientId}-${result.date}`)) {
                        skippedDuplicates += 1;
                        continue;
                    }
                }

                // If no matched patient, create a new one from the OCR name
                if (!patientId) {
                    const nameKey = normalizeNameForMatch(result.rawName);
                    patientId = createdPatientIdsByName.get(nameKey);

                    if (!patientId) {
                        patientId = await addPatient({
                            fullName: result.rawName,
                            nicknames: [],
                            phoneNumbers: [],
                            alternateContacts: [],
                            address: "",
                            status: "active",
                            notes: "Created from scan import",
                        });
                        createdPatientIdsByName.set(nameKey, patientId);
                    }
                }

                const normalizedImport = parseVisitTypeAndName({
                    rawName: result.rawName,
                    visitType: result.visitType,
                });
                const visitType = normalizedImport.visitType;
                // Keep any plausible code, configured or not — an unconfigured
                // PT26 renders gray and shows up in Settings under
                // "Unconfigured types found". The shape guard is load-bearing:
                // normalizeVisitType falls through to a bare uppercase, so
                // without it a garbage OCR read would land on the appointment.
                const validVisitType: VisitType = isPlausibleVisitTypeCode(visitType)
                    ? visitType
                    : null;
                const notesWithVisitType = [
                    visitType ? `Visit Type: ${visitType}` : "",
                    result.notes ?? "",
                ]
                    .filter(Boolean)
                    .join("\n")
                    .trim();

                const appointmentId = await createAppointment({
                    patientId,
                    date: result.date,
                    startTime: result.time,
                    duration: result.duration,
                    status: "scheduled",
                    syncStatus: "local",
                    visitType: validVisitType,
                    notes: notesWithVisitType || undefined,
                });

                importedMap.set(`${patientId}-${result.date}`, appointmentId);

                importedAppointments.push({
                    appointmentId,
                    patientId,
                    date: result.date,
                    startTime: result.time,
                    duration: result.duration,
                });
            }

            // Attach NOMNC chip notes to matching real visits
            for (const result of nomncResults) {
                const patientId = result.matchedPatientId;
                if (!patientId) continue;

                const key = `${patientId}-${result.date}`;
                let targetId = importedMap.get(key);

                // Check existing appointments if not in this batch
                if (!targetId) {
                    const existing = useAppointmentStore.getState().appointments.find(
                        (a) => a.patientId === patientId && a.date === result.date
                    );
                    if (existing) targetId = existing.id;
                }

                if (targetId) {
                    const target = useAppointmentStore.getState().appointments.find(
                        (a) => a.id === targetId
                    );
                    const existingNotes = target?.chipNotes ?? [];
                    if (!existingNotes.includes("NOMNC")) {
                        await updateAppointment(targetId, {
                            chipNotes: [...existingNotes, "NOMNC"],
                        });
                    }
                }
            }

                if (!reorderByRoute) return null;
                return await optimizeImportedAppointments(importedAppointments);
            });

            const duplicateNote =
                skippedDuplicates > 0
                    ? ` Skipped ${skippedDuplicates} visit${skippedDuplicates === 1 ? "" : "s"} already on the schedule.`
                    : "";

            if (!optimization) {
                setImportRouteMessage(`Kept the scanned times.${duplicateNote}`);
            } else if (optimization.optimizedDays > 0) {
                const messageParts = [
                    `Auto-optimized ${optimization.optimizedDays} day${
                        optimization.optimizedDays === 1 ? "" : "s"
                    } by starting with farthest patients and routing back toward home.`,
                ];
                if (optimization.unresolvedStops > 0) {
                    messageParts.push(
                        `${optimization.unresolvedStops} stop${
                            optimization.unresolvedStops === 1 ? "" : "s"
                        } kept original relative order (missing coordinates).`
                    );
                }
                setImportRouteMessage(messageParts.join(" ") + duplicateNote);
            } else if (optimization.unresolvedStops > 0) {
                setImportRouteMessage(
                    `Could not fully optimize route order for ${optimization.unresolvedStops} stop${
                        optimization.unresolvedStops === 1 ? "" : "s"
                    } due to missing coordinates.${duplicateNote}`
                );
            } else {
                setImportRouteMessage(
                    `Imported appointments kept their original order for each day.${duplicateNote}`
                );
            }

            // Navigate schedule to the week containing imported appointments
            const earliestDate = importedAppointments
                .map((a) => a.date)
                .sort()[0];
            if (earliestDate) {
                useScheduleStore.getState().setSelectedDate(earliestDate);
            }

            // Force SchedulePage to reload data even if already mounted
            if (typeof window !== "undefined") {
                window.dispatchEvent(new Event("pt-scheduler:appointments-synced"));
            }

            setImportSuccess(importedAppointments.length);
            setResults([]);
        } catch (err) {
            setError(err instanceof Error ? err.message : "Failed to import appointments.");
        } finally {
            setIsImporting(false);
        }
    };

    const confirmedCount = results.filter((r) => r.confirmed && !r.skipped).length;
    const pendingCount = results.filter((r) => !r.confirmed && !r.skipped).length;
    const skippedCount = results.filter((r) => r.skipped).length;
    // Confirmed rows that the import will pass over as already scheduled.
    const duplicateSkipCount = results.filter(
        (r) => r.confirmed && !r.skipped && !r.importDuplicate && existingVisitTimeFor(r)
    ).length;
    const importCount = confirmedCount - duplicateSkipCount;

    const getTierBadge = (tier: MatchTier, confidence: number) => {
        const styles = {
            auto: "bg-green-50 dark:bg-green-950 text-green-700 dark:text-green-300",
            confirm: "bg-amber-100 dark:bg-amber-950 text-amber-600 dark:text-amber-400",
            manual: "bg-red-50 dark:bg-red-950 text-red-600 dark:text-red-400",
        };
        const labels = {
            auto: `Auto (${confidence}%)`,
            confirm: `Review (${confidence}%)`,
            manual: confidence > 0 ? `Manual (${confidence}%)` : "No Match",
        };
        return (
            <span className={`px-2 py-0.5 rounded text-xs font-medium ${styles[tier]}`}>
                {labels[tier]}
            </span>
        );
    };

    return (
        <div className="pb-20 p-4 max-w-2xl mx-auto">
            <h1 className="text-xl font-medium text-[var(--color-text-primary)] mb-4">Scan Schedule</h1>

            {/* Target Week Picker */}
            <div className="mb-4 p-3 bg-[var(--color-surface)] border border-[var(--color-border)] rounded-lg">
                <div className="flex items-center gap-2 mb-2">
                    <Calendar className="w-4 h-4 text-[var(--color-text-secondary)]" />
                    <span className="text-sm font-medium text-[var(--color-text-primary)]">Import for week:</span>
                </div>
                <div className="flex gap-2 mb-2">
                    <button
                        onClick={() => handleWeekMode("this")}
                        className={`px-3 py-1.5 text-sm rounded-lg border transition-colors ${
                            weekMode === "this"
                                ? "bg-[var(--color-primary)] text-white border-[var(--color-primary)]"
                                : "bg-[var(--color-surface)] text-[var(--color-text-primary)] border-[var(--color-border)] hover:bg-[var(--color-surface-hover)]"
                        }`}
                    >
                        This Week
                    </button>
                    <button
                        onClick={() => handleWeekMode("next")}
                        className={`px-3 py-1.5 text-sm rounded-lg border transition-colors ${
                            weekMode === "next"
                                ? "bg-[var(--color-primary)] text-white border-[var(--color-primary)]"
                                : "bg-[var(--color-surface)] text-[var(--color-text-primary)] border-[var(--color-border)] hover:bg-[var(--color-surface-hover)]"
                        }`}
                    >
                        Next Week
                    </button>
                    <button
                        onClick={() => handleWeekMode("custom")}
                        className={`px-3 py-1.5 text-sm rounded-lg border transition-colors ${
                            weekMode === "custom"
                                ? "bg-[var(--color-primary)] text-white border-[var(--color-primary)]"
                                : "bg-[var(--color-surface)] text-[var(--color-text-primary)] border-[var(--color-border)] hover:bg-[var(--color-surface-hover)]"
                        }`}
                    >
                        Custom
                    </button>
                </div>
                {weekMode === "custom" && (
                    <input
                        type="date"
                        value={targetWeek}
                        onChange={(e) => {
                            if (e.target.value) {
                                const picked = new Date(e.target.value + "T00:00:00");
                                const monday = startOfWeek(picked, { weekStartsOn: 1 });
                                setTargetWeek(format(monday, "yyyy-MM-dd"));
                            }
                        }}
                        className="input-google text-sm mb-2"
                    />
                )}
                <p className="text-xs text-[var(--color-text-secondary)]">
                    Importing for: <span className="font-medium">{targetWeekLabel}</span>
                </p>
            </div>

            {/* Upload Area */}
            <div
                onDragOver={(e) => {
                    e.preventDefault();
                    setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={handleDrop}
                className={`
                    border-2 border-dashed rounded-xl p-8 text-center transition-colors
                    ${isDragging ? "border-[var(--color-primary)] bg-[var(--color-primary-light)]" : "border-[var(--color-border)] bg-[var(--color-surface-hover)]"}
                `}
            >
                {isProcessing ? (
                    <div>
                        <div className="animate-spin w-10 h-10 border-3 border-[var(--color-primary)] border-t-transparent rounded-full mx-auto mb-3" />
                        <p className="text-[var(--color-text-primary)]">Processing image...</p>
                        <p className="text-sm text-[var(--color-text-secondary)] mt-1">Extracting appointments with AI</p>
                    </div>
                ) : (
                    <>
                        <Upload className="w-12 h-12 mx-auto text-[var(--color-text-secondary)] mb-4" />
                        <p className="text-[var(--color-text-primary)] mb-2">
                            Drag & drop a schedule screenshot
                        </p>
                        <p className="text-sm text-[var(--color-text-secondary)] mb-4">or</p>
                        <div className="flex justify-center gap-3">
                            <label className="cursor-pointer">
                                <Button variant="primary" as="span">
                                    <FileText className="w-4 h-4 mr-2" />
                                    Choose File
                                </Button>
                                <input
                                    type="file"
                                    accept="image/*"
                                    onChange={handleFileInput}
                                    className="hidden"
                                />
                            </label>
                            <label className="cursor-pointer">
                                <Button variant="secondary" as="span">
                                    <Camera className="w-4 h-4 mr-2" />
                                    Take Photo
                                </Button>
                                <input
                                    type="file"
                                    accept="image/*"
                                    capture="environment"
                                    onChange={handleFileInput}
                                    className="hidden"
                                />
                            </label>
                        </div>
                    </>
                )}
            </div>

            {/* Error */}
            {error && (
                <div className="mt-4 p-3 bg-red-50 dark:bg-red-950 border border-red-600 dark:border-red-400 rounded-lg text-red-600 dark:text-red-400 flex items-start gap-2">
                    <AlertCircle className="w-5 h-5 flex-shrink-0 mt-0.5" />
                    <span>{error}</span>
                </div>
            )}

            {/* Import Success */}
            {importSuccess !== null && (
                <div className="mt-4 p-4 bg-green-50 dark:bg-green-950 border border-green-600 dark:border-green-400 rounded-lg text-green-700 dark:text-green-300">
                    <div className="flex items-center gap-2 mb-2">
                        <Check className="w-5 h-5" />
                        <span className="font-medium">
                            Successfully imported {importSuccess} appointment{importSuccess !== 1 ? "s" : ""}!
                        </span>
                    </div>
                    {importRouteMessage && (
                        <p className="text-sm mb-2 text-green-800 dark:text-green-400">{importRouteMessage}</p>
                    )}
                    <Button
                        variant="primary"
                        size="sm"
                        onClick={() => navigate("/")}
                    >
                        View Schedule
                    </Button>
                </div>
            )}

            {/* Results */}
            {results.length > 0 && (
                <div className="mt-6 space-y-4">
                    <div className="flex items-center justify-between">
                        <h2 className="text-lg font-medium text-[var(--color-text-primary)]">
                            Extracted Appointments ({results.length})
                        </h2>
                        <div className="text-sm text-[var(--color-text-secondary)]">
                            {confirmedCount} confirmed, {pendingCount} pending
                            {skippedCount > 0 ? `, ${skippedCount} skipped` : ""}
                        </div>
                    </div>

                    {results.map((result, index) => {
                        const existingTime = existingVisitTimeFor(result);
                        if (result.skipped) {
                            return (
                                <Card key={index} className="opacity-60">
                                    <div className="flex items-center justify-between gap-3">
                                        <span className="text-sm text-[var(--color-text-secondary)] line-through truncate">
                                            {result.rawName} · {result.date} {result.time}
                                        </span>
                                        <button
                                            onClick={() => handleSetSkipped(index, false)}
                                            className="flex items-center gap-1 text-sm text-[var(--color-primary)] py-1.5 px-3 rounded-lg border border-[var(--color-border)] hover:bg-[var(--color-surface-hover)]"
                                        >
                                            <Undo2 className="w-4 h-4" />
                                            Don't skip
                                        </button>
                                    </div>
                                </Card>
                            );
                        }
                        return (
                        <Card key={index} className={result.confirmed ? "border-l-4 border-l-green-600" : ""}>
                            <div className="flex items-start justify-between gap-3">
                                <div className="flex-1 min-w-0">
                                    <div className="flex items-center gap-2 flex-wrap">
                                        <span className="font-medium text-[var(--color-text-primary)]">
                                            {result.rawName}
                                        </span>
                                        {result.isMatching ? (
                                            <span className="px-2 py-0.5 rounded text-xs font-medium bg-[var(--color-surface-hover)] text-[var(--color-text-secondary)]">
                                                Matching...
                                            </span>
                                        ) : (
                                            getTierBadge(result.tier, result.confidence)
                                        )}
                                    </div>
                                    <p className="text-sm text-[var(--color-text-secondary)] mt-1">
                                        {format(new Date(result.date + "T00:00:00"), "EEE")} {result.date} at {result.time} ({result.duration} min)
                                    </p>
                                    {result.visitType && (
                                        <p className="text-sm text-[var(--color-text-secondary)] mt-1">
                                            Visit type: <span className="font-medium">{result.visitType}</span>
                                        </p>
                                    )}
                                    {result.notes && (
                                        <p className="text-sm text-[var(--color-text-secondary)] mt-1 italic">
                                            {result.notes}
                                        </p>
                                    )}
                                </div>

                                {result.confirmed && (
                                    <div className="flex-shrink-0 w-8 h-8 rounded-full bg-green-600 flex items-center justify-center">
                                        <Check className="w-4 h-4 text-white" />
                                    </div>
                                )}
                            </div>

                            {/* Match result */}
                            {result.matchedPatientId && (
                                <div className="mt-3 p-2 bg-[var(--color-surface-hover)] rounded flex items-center justify-between">
                                    <span className="text-sm text-[var(--color-text-primary)]">
                                        Matched: <span className="font-medium">{result.matchedPatientName}</span>
                                    </span>
                                    {result.confirmed && (
                                        <button
                                            onClick={() => handleChangeMatch(index)}
                                            className="flex items-center gap-1 text-sm text-[var(--color-primary)] py-1 px-2 rounded-lg hover:bg-[var(--color-surface)]"
                                            aria-label="Change match"
                                        >
                                            <Pencil className="w-3.5 h-3.5" />
                                            Change
                                        </button>
                                    )}
                                    {!result.confirmed && (
                                        <div className="flex gap-2">
                                            <button
                                                onClick={() => handleConfirm(index)}
                                                className="p-1.5 rounded-full bg-green-600 text-white hover:bg-green-700 transition-colors"
                                                aria-label="Confirm match"
                                            >
                                                <Check className="w-4 h-4" />
                                            </button>
                                            <button
                                                onClick={() => handleReject(index)}
                                                className="p-1.5 rounded-full bg-red-600 text-white hover:bg-red-700 transition-colors"
                                                aria-label="Reject match"
                                            >
                                                <X className="w-4 h-4" />
                                            </button>
                                        </div>
                                    )}
                                </div>
                            )}

                            {result.confirmed && !result.matchedPatientId && (
                                <div className="mt-3 p-2 bg-[var(--color-surface-hover)] rounded flex items-center justify-between">
                                    <span className="text-sm text-[var(--color-text-primary)]">
                                        Will add as a <span className="font-medium">new patient</span>
                                    </span>
                                    <button
                                        onClick={() => handleChangeMatch(index)}
                                        className="flex items-center gap-1 text-sm text-[var(--color-primary)] py-1 px-2 rounded-lg hover:bg-[var(--color-surface)]"
                                        aria-label="Change match"
                                    >
                                        <Pencil className="w-3.5 h-3.5" />
                                        Change
                                    </button>
                                </div>
                            )}

                            {/* Alternatives / Manual selection */}
                            {!result.confirmed && !result.isMatching && (
                                <div className="mt-3">
                                    {result.alternatives.length > 0 && (
                                        <div className="mb-2">
                                            <p className="text-sm text-[var(--color-text-secondary)] mb-1">Possible matches:</p>
                                            <div className="flex flex-wrap gap-2">
                                                {result.alternatives.map((alt) => (
                                                    <button
                                                        key={alt.id}
                                                        onClick={() => handleSelectPatient(index, alt.id, alt.name)}
                                                        className="px-3 py-1 text-sm bg-[var(--color-primary-light)] text-[var(--color-primary)] rounded-full hover:bg-[var(--color-primary-light)] transition-colors"
                                                    >
                                                        {alt.name} ({alt.confidence}%)
                                                    </button>
                                                ))}
                                            </div>
                                        </div>
                                    )}

                                    <div>
                                        <p className="text-sm text-[var(--color-text-secondary)] mb-1">
                                            {result.matchedPatientId ? "Or select different patient:" : "Select patient:"}
                                        </p>
                                        <select
                                            value=""
                                            onChange={(e) => {
                                                const selected = patients.find((p) => p.id === e.target.value);
                                                if (selected) {
                                                    handleSelectPatient(index, selected.id, selected.fullName);
                                                }
                                            }}
                                            className="w-full input-google text-sm"
                                        >
                                            <option value="">Choose a patient...</option>
                                            {patients
                                                .sort((a, b) => a.fullName.localeCompare(b.fullName))
                                                .map((p) => (
                                                    <option key={p.id} value={p.id}>
                                                        {p.fullName}
                                                        {p.status === "discharged" ? " (discharged)" : ""}
                                                        {p.status === "for-other-pt" ? " (other PT)" : ""}
                                                        {p.status === "evaluation" ? " (eval)" : ""}
                                                    </option>
                                                ))}
                                        </select>
                                    </div>

                                    {/* Import as new patient for unmatched names */}
                                    {!result.matchedPatientId && (
                                        <button
                                            onClick={() => {
                                                setResults((prev) =>
                                                    prev.map((r, i) =>
                                                        i === index ? { ...r, confirmed: true } : r
                                                    )
                                                );
                                            }}
                                            className="mt-2 flex items-center gap-2 text-sm text-[var(--color-primary)] hover:text-[var(--color-primary-hover)] transition-colors py-1.5 px-3 rounded-lg border border-[var(--color-border)] hover:bg-[var(--color-surface-hover)]"
                                        >
                                            <UserPlus className="w-4 h-4" />
                                            Import as New Patient
                                        </button>
                                    )}
                                </div>
                            )}

                            {existingTime && !result.isMatching && (
                                <div className="mt-2 text-sm text-amber-700 dark:text-amber-400 flex items-start gap-1">
                                    <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                                    <span className="flex-1">
                                        {result.importDuplicate
                                            ? `Already has a visit this day at ${existingTime} — will be added anyway.`
                                            : `Already on the schedule this day at ${existingTime} — won't be imported again.`}
                                    </span>
                                    <button
                                        onClick={() =>
                                            setResults((prev) =>
                                                prev.map((r, i) =>
                                                    i === index ? { ...r, importDuplicate: !r.importDuplicate } : r
                                                )
                                            )
                                        }
                                        className="underline flex-shrink-0"
                                    >
                                        {result.importDuplicate ? "Don't add" : "Add anyway"}
                                    </button>
                                </div>
                            )}

                            {result.uncertain && (
                                <p className="text-amber-600 dark:text-amber-400 text-sm mt-2 flex items-center gap-1">
                                    <AlertCircle className="w-4 h-4" />
                                    Low OCR confidence - please verify
                                </p>
                            )}

                            {!result.isMatching && (
                                <div className="mt-2 flex justify-end">
                                    <button
                                        onClick={() => handleSetSkipped(index, true)}
                                        className="flex items-center gap-1 text-sm text-[var(--color-text-secondary)] py-1 px-2 rounded-lg hover:bg-[var(--color-surface-hover)]"
                                    >
                                        <SkipForward className="w-4 h-4" />
                                        Skip this visit
                                    </button>
                                </div>
                            )}
                        </Card>
                        );
                    })}

                    <label className="flex items-start gap-2 pt-2 text-sm text-[var(--color-text-primary)]">
                        <input
                            type="checkbox"
                            checked={reorderByRoute}
                            onChange={(e) => setReorderByRoute(e.target.checked)}
                            className="mt-0.5"
                        />
                        <span>
                            Re-order each day by distance
                            <span className="block text-xs text-[var(--color-text-secondary)]">
                                Farthest first, starting at 9:00. Replaces the scanned times.
                            </span>
                        </span>
                    </label>

                    {/* Import button */}
                    <div className="flex gap-3 pt-4">
                        <Button
                            variant="secondary"
                            className="flex-1"
                            onClick={() => {
                                setResults([]);
                                setError(null);
                            }}
                        >
                            Clear All
                        </Button>
                        <Button
                            variant="primary"
                            className="flex-1"
                            onClick={handleImportConfirmed}
                            disabled={importCount === 0 || isImporting}
                        >
                            {isImporting
                                ? "Importing..."
                                : `Import ${importCount} Appointment${importCount !== 1 ? "s" : ""}`}
                        </Button>
                    </div>
                </div>
            )}

            {/* Instructions when no results */}
            {results.length === 0 && !isProcessing && !importSuccess && (
                <div className="mt-8 space-y-4">
                    <h2 className="text-lg font-medium text-[var(--color-text-primary)]">How it works</h2>
                    <ol className="list-decimal list-inside space-y-2 text-[var(--color-text-primary)]">
                        <li>Take a screenshot of your schedule (from any source)</li>
                        <li>Upload or drag the image above</li>
                        <li>AI extracts patient names, dates, and times</li>
                        <li>Review and confirm the matched patients</li>
                        <li>Import directly to your schedule</li>
                    </ol>
                </div>
            )}
        </div>
    );
}
