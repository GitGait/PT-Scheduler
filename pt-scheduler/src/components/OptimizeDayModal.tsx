import { useEffect } from "react";
import { X, Route, ArrowRight, Car, AlertTriangle } from "lucide-react";
import { Button } from "./ui/Button";
import type { OptimizePlan } from "../utils/optimizeDay";

interface OptimizeDayModalProps {
    date: string;
    plan: OptimizePlan;
    getName: (appointmentId: string) => string;
    onApply: () => void;
    onCancel: () => void;
}

const formatTime = (minutes: number) => {
    const h = Math.floor(minutes / 60);
    return `${((h + 11) % 12) + 1}:${String(minutes % 60).padStart(2, "0")} ${h >= 12 ? "PM" : "AM"}`;
};

/** Shows the proposed new order and times so "Optimize" never moves visits without a look first. */
export function OptimizeDayModal({ date, plan, getName, onApply, onCancel }: OptimizeDayModalProps) {
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") onCancel();
        };
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
    }, [onCancel]);

    const changedCount = plan.moves.filter((m) => m.newStartMinutes !== m.oldStartMinutes).length;
    const dayLabel = new Date(`${date}T12:00:00`).toLocaleDateString("en-US", {
        weekday: "long",
        month: "short",
        day: "numeric",
    });

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30" onClick={onCancel}>
            <div
                role="dialog"
                aria-modal="true"
                aria-labelledby="optimize-day-title"
                className="bg-[var(--color-surface)] rounded-lg shadow-2xl w-full max-w-md mx-4 max-h-[85vh] flex flex-col animate-slide-in"
                onClick={(e) => e.stopPropagation()}
            >
                <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--color-border)]">
                    <h2 id="optimize-day-title" className="flex items-center gap-2 text-lg font-medium text-[var(--color-text-primary)]">
                        <Route className="w-5 h-5 text-[var(--color-primary)]" />
                        Optimize {dayLabel}
                    </h2>
                    <button
                        onClick={onCancel}
                        className="w-9 h-9 flex items-center justify-center rounded-full hover:bg-[var(--color-surface-hover)]"
                        aria-label="Close"
                    >
                        <X className="w-5 h-5 text-[var(--color-text-secondary)]" />
                    </button>
                </div>

                <div className="px-5 py-3 overflow-y-auto space-y-3">
                    <p className="text-sm text-[var(--color-text-secondary)]">
                        Farthest from home first, with drive time between stops.
                        {plan.pinnedCount > 0 &&
                            ` ${plan.pinnedCount} item${plan.pinnedCount === 1 ? "" : "s"} (done, cancelled, personal or already started) stay put.`}
                    </p>
                    <ol className="space-y-1.5">
                        {plan.moves.map((move, index) => {
                            const changed = move.newStartMinutes !== move.oldStartMinutes;
                            return (
                                <li key={move.id}>
                                    {move.driveMinutesBefore != null && index > 0 && (
                                        <div className="flex items-center gap-1 pl-7 pb-1 text-xs text-[var(--color-text-tertiary)]">
                                            <Car className="w-3 h-3" /> ~{move.driveMinutesBefore} min drive
                                        </div>
                                    )}
                                    <div className="flex items-center gap-2 text-sm">
                                        <span className="w-5 text-right text-[var(--color-text-tertiary)]">{index + 1}.</span>
                                        <span className="flex-1 truncate text-[var(--color-text-primary)]">{getName(move.id)}</span>
                                        {changed ? (
                                            <span className="flex items-center gap-1 shrink-0 tabular-nums">
                                                <span className="text-[var(--color-text-tertiary)] line-through">{formatTime(move.oldStartMinutes)}</span>
                                                <ArrowRight className="w-3 h-3 text-[var(--color-text-tertiary)]" />
                                                <span className="font-medium text-[var(--color-primary)]">{formatTime(move.newStartMinutes)}</span>
                                            </span>
                                        ) : (
                                            <span className="shrink-0 tabular-nums text-[var(--color-text-secondary)]">
                                                {formatTime(move.newStartMinutes)} (same)
                                            </span>
                                        )}
                                    </div>
                                </li>
                            );
                        })}
                    </ol>
                    <p className="text-xs text-[var(--color-text-tertiary)]">
                        Drive times are straight-line estimates (~{plan.totalDriveMinutes} min total).
                    </p>
                    {plan.runsLate && (
                        <p className="flex items-start gap-1.5 text-sm text-amber-700 dark:text-amber-400">
                            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                            This runs past 8 PM, and visits after that are hidden on the grid.
                        </p>
                    )}
                </div>

                <div className="flex justify-end gap-2 px-5 py-3 border-t border-[var(--color-border)]">
                    <Button variant="secondary" onClick={onCancel}>Cancel</Button>
                    <Button onClick={onApply} disabled={changedCount === 0}>
                        {changedCount === 0 ? "Already optimal" : `Move ${changedCount} visit${changedCount === 1 ? "" : "s"}`}
                    </Button>
                </div>
            </div>
        </div>
    );
}
