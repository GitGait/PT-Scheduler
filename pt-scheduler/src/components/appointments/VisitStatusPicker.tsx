import { Check, X, UserX, CalendarClock } from "lucide-react";
import type { ReactNode } from "react";
import type { AppointmentStatus } from "../../types";

type PickableStatus = Exclude<AppointmentStatus, "on-hold">;

const OPTIONS: { status: PickableStatus; label: string; icon: ReactNode; activeClass: string }[] = [
    {
        status: "scheduled",
        label: "Scheduled",
        icon: <CalendarClock className="w-4 h-4" />,
        activeClass: "bg-[var(--color-primary-light)] text-[var(--color-primary)] border-[var(--color-primary)]",
    },
    {
        status: "completed",
        label: "Done",
        icon: <Check className="w-4 h-4" />,
        activeClass: "bg-green-100 dark:bg-green-950 text-green-700 dark:text-green-300 border-green-500",
    },
    {
        status: "cancelled",
        label: "Cancelled",
        icon: <X className="w-4 h-4" />,
        activeClass: "bg-red-50 dark:bg-red-950 text-red-700 dark:text-red-300 border-red-400",
    },
    {
        status: "no-show",
        label: "No-show",
        icon: <UserX className="w-4 h-4" />,
        activeClass: "bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300 border-amber-500",
    },
];

interface VisitStatusPickerProps {
    status: AppointmentStatus;
    onChange: (status: PickableStatus) => void;
}

/** Row of buttons to mark a visit Done, Cancelled or No-show (or back to Scheduled). */
export function VisitStatusPicker({ status, onChange }: VisitStatusPickerProps) {
    return (
        <div className="grid grid-cols-4 gap-1.5 px-2" role="group" aria-label="Visit status">
            {OPTIONS.map((option) => {
                const active = option.status === status;
                return (
                    <button
                        key={option.status}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                            if (!active) onChange(option.status);
                        }}
                        className={`flex flex-col items-center gap-0.5 py-2 rounded-lg border text-[11px] font-medium transition-colors ${
                            active
                                ? option.activeClass
                                : "border-[var(--color-border)] text-[var(--color-text-secondary)] active:bg-[var(--color-surface-hover)]"
                        }`}
                    >
                        {option.icon}
                        {option.label}
                    </button>
                );
            })}
        </div>
    );
}

/** Small label in front of a visit's name on the schedule when it isn't just "scheduled". */
export function VisitStatusTag({ status }: { status: AppointmentStatus }) {
    if (status === "completed") {
        return <Check className="inline w-3.5 h-3.5 mr-0.5 -mt-0.5" aria-label="Done" />;
    }
    if (status === "cancelled") {
        return <span className="mr-1 px-1 rounded bg-black/30 text-[10px] uppercase tracking-wide no-underline">Cancelled</span>;
    }
    if (status === "no-show") {
        return <span className="mr-1 px-1 rounded bg-black/30 text-[10px] uppercase tracking-wide no-underline">No-show</span>;
    }
    return null;
}
