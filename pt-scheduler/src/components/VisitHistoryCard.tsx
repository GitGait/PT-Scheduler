import { useEffect, useMemo, useState } from "react";
import { Card, CardHeader } from "./ui/Card";
import { appointmentDB } from "../db/operations";
import { formatVisitDate, formatVisitTime, isPastVisit, summarizeVisits } from "../utils/scheduling";
import type { Appointment, AppointmentStatus } from "../types";

const RECENT_COUNT = 8;

const STATUS_LABELS: Partial<Record<AppointmentStatus, string>> = {
    completed: "Done",
    cancelled: "Cancelled",
    "no-show": "No-show",
    "on-hold": "On hold",
};

function VisitRows({ visits }: { visits: Appointment[] }) {
    return (
        <ul className="divide-y divide-[var(--color-border)]">
            {visits.map((visit) => (
                <li key={visit.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                    <span className="text-[var(--color-text-primary)]">
                        {formatVisitDate(visit.date)}, {formatVisitTime(visit.startTime)}
                    </span>
                    <span className="text-[var(--color-text-secondary)] text-right">
                        {[visit.visitType, STATUS_LABELS[visit.status]].filter(Boolean).join(" · ")}
                    </span>
                </li>
            ))}
        </ul>
    );
}

/** A patient's upcoming and past visits, for the patient page. */
export function VisitHistoryCard({ patientId }: { patientId: string }) {
    const [visits, setVisits] = useState<Appointment[] | null>(null);
    const [showAll, setShowAll] = useState(false);

    useEffect(() => {
        let cancelled = false;
        const load = async () => {
            const loaded = await appointmentDB.byPatient(patientId);
            if (!cancelled) setVisits(loaded);
        };
        const reload = () => void load().catch((err) => console.error("Loading visits failed:", err));
        reload();
        window.addEventListener("pt-scheduler:appointments-synced", reload);
        return () => {
            cancelled = true;
            window.removeEventListener("pt-scheduler:appointments-synced", reload);
        };
    }, [patientId]);

    const { upcoming, past, count } = useMemo(() => {
        const sorted = [...(visits ?? [])].sort((a, b) =>
            `${a.date}T${a.startTime}`.localeCompare(`${b.date}T${b.startTime}`)
        );
        const now = new Date();
        return {
            upcoming: sorted.filter((v) => !isPastVisit(v, now)),
            past: sorted.filter((v) => isPastVisit(v, now)).reverse(),
            count: summarizeVisits(sorted, now).count,
        };
    }, [visits]);

    if (visits === null) return null;

    return (
        <Card>
            <CardHeader title="Visits" subtitle={`${count} so far, ${upcoming.length} coming up`} />
            {upcoming.length > 0 && (
                <>
                    <h4 className="text-xs font-medium text-[var(--color-text-secondary)]">Coming up</h4>
                    <VisitRows visits={upcoming} />
                </>
            )}
            {past.length > 0 && (
                <>
                    <h4 className="mt-3 text-xs font-medium text-[var(--color-text-secondary)]">Past</h4>
                    <VisitRows visits={showAll ? past : past.slice(0, RECENT_COUNT)} />
                    {past.length > RECENT_COUNT && (
                        <button
                            type="button"
                            onClick={() => setShowAll((current) => !current)}
                            className="mt-2 text-sm text-[var(--color-primary)] hover:underline"
                        >
                            {showAll ? "Show fewer" : `Show all ${past.length} past visits`}
                        </button>
                    )}
                </>
            )}
        </Card>
    );
}
