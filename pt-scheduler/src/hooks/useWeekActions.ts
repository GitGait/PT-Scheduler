import { useState } from "react";
import { useAppointmentStore } from "../stores";
import { useScheduleStore } from "../stores";
import { db } from "../db/schema";
import type { Appointment } from "../types";
import {
    DAY_END_MINUTES,
    getHomeBase,
    minutesToTimeString,
    timeStringToMinutes,
    todayIso,
} from "../utils/scheduling";
import { planOptimizedDay, type BlockedInterval, type OptimizePlan, type OptimizeVisit } from "../utils/optimizeDay";
import type { ExternalCalendarEvent } from "../stores";
import { isPersonalEvent } from "../utils/personalEventColors";
import { beginUndoBatch, endUndoBatch, abortUndoBatch } from "../stores/undoStore";

const REQUEST_SYNC_EVENT = "pt-scheduler:request-sync";
const triggerSync = () => {
    window.dispatchEvent(new Event(REQUEST_SYNC_EVENT));
};

interface WeekActionsResult {
    weekActionInProgress: boolean;
    weekActionMessage: string | null;
    weekActionError: string | null;
    autoArrangeInProgressByDay: Record<string, boolean>;
    autoArrangeError: string | null;
    handleClearWeek: () => Promise<void>;
    optimizePreview: { date: string; plan: OptimizePlan } | null;
    prepareOptimizeDay: (date: string) => Promise<void>;
    applyOptimizePreview: () => Promise<void>;
    cancelOptimizePreview: () => void;
}

export function useWeekActions(
    weekDates: string[],
    appointmentsByDay: Record<string, Appointment[]>,
    homeCoordinates: { lat: number; lng: number } | null,
    resolvePatientCoordinatesForRouting: (id: string) => Promise<{ lat: number; lng: number } | null>,
    resetInteractionState: () => void,
    externalEventsByDay: Record<string, ExternalCalendarEvent[]> = {},
): WeekActionsResult {
    const { update, delete: deleteAppointment, loadByRange } = useAppointmentStore();
    const { setSelectedDate } = useScheduleStore();

    const [weekActionInProgress, setWeekActionInProgress] = useState(false);
    const [weekActionMessage, setWeekActionMessage] = useState<string | null>(null);
    const [weekActionError, setWeekActionError] = useState<string | null>(null);
    const [autoArrangeInProgressByDay, setAutoArrangeInProgressByDay] = useState<Record<string, boolean>>({});
    const [autoArrangeError, setAutoArrangeError] = useState<string | null>(null);
    const [optimizePreview, setOptimizePreview] = useState<{ date: string; plan: OptimizePlan } | null>(null);

    const weekStart = weekDates[0];
    const weekEnd = weekDates[6];

    /** Works out the new times for a day without changing anything. */
    const prepareOptimizeDay = async (date: string) => {
        const dayAppointments = appointmentsByDay[date] ?? [];
        const movableAppointments: Appointment[] = [];
        const blocked: BlockedInterval[] = [];
        const isToday = date === todayIso();
        const now = new Date();
        const nowMinutes = now.getHours() * 60 + now.getMinutes();

        for (const appointment of dayAppointments) {
            const start = timeStringToMinutes(appointment.startTime);
            const alreadyStarted = isToday && start < nowMinutes;
            const canMove =
                !isPersonalEvent(appointment) &&
                appointment.status === "scheduled" &&
                !alreadyStarted;
            if (canMove) {
                movableAppointments.push(appointment);
            } else if (appointment.status !== "cancelled" && appointment.status !== "no-show") {
                blocked.push({ start, end: start + appointment.duration });
            }
        }
        for (const event of externalEventsByDay[date] ?? []) {
            // All-day events have a date with no time; they don't block hours.
            if (!event.startDateTime.includes("T")) continue;
            const s = new Date(event.startDateTime);
            const e = new Date(event.endDateTime);
            blocked.push({
                start: s.getHours() * 60 + s.getMinutes(),
                end: e.getHours() * 60 + e.getMinutes(),
            });
        }

        if (movableAppointments.length < 2) {
            setAutoArrangeError(
                movableAppointments.length === 0
                    ? "Nothing to optimize: no upcoming scheduled visits that day."
                    : "Only one visit can move that day, so there's nothing to reorder."
            );
            setTimeout(() => setAutoArrangeError(null), 5000);
            return;
        }

        setAutoArrangeError(null);
        setAutoArrangeInProgressByDay((current) => ({ ...current, [date]: true }));
        try {
            const movable: OptimizeVisit[] = [];
            for (const appointment of movableAppointments) {
                movable.push({
                    id: appointment.id,
                    startTime: appointment.startTime,
                    duration: appointment.duration,
                    coords: await resolvePatientCoordinatesForRouting(appointment.patientId),
                });
            }
            const homeBase = getHomeBase();
            const plan = planOptimizedDay({
                movable,
                pinnedCount: dayAppointments.length - movable.length,
                blocked,
                home: homeCoordinates ?? { lat: homeBase.lat, lng: homeBase.lng },
                notBeforeMinutes: isToday ? nowMinutes : undefined,
                dayEndMinutes: DAY_END_MINUTES,
            });
            setOptimizePreview({ date, plan });
        } catch (err) {
            setAutoArrangeError(
                err instanceof Error ? err.message : "Couldn't work out an optimized order for this day."
            );
            setTimeout(() => setAutoArrangeError(null), 5000);
        } finally {
            setAutoArrangeInProgressByDay((current) => ({ ...current, [date]: false }));
        }
    };

    const cancelOptimizePreview = () => setOptimizePreview(null);

    /** Writes the previewed times as one undo entry. */
    const applyOptimizePreview = async () => {
        if (!optimizePreview) return;
        const { date, plan } = optimizePreview;
        setOptimizePreview(null);
        setAutoArrangeInProgressByDay((current) => ({ ...current, [date]: true }));
        try {
            // The store's no-op suppression keeps an already-optimal day from
            // producing an undo entry at all.
            beginUndoBatch("auto-arrange", "Day auto-arranged");
            for (const move of plan.moves) {
                if (move.newStartMinutes === move.oldStartMinutes) continue;
                await update(move.id, { date, startTime: minutesToTimeString(move.newStartMinutes) });
            }
            endUndoBatch();
            await loadByRange(weekStart, weekEnd);
            setSelectedDate(date);
            triggerSync();
        } catch (err) {
            abortUndoBatch();
            setAutoArrangeError(
                err instanceof Error ? err.message : "Failed to auto arrange appointments for this day."
            );
            setTimeout(() => setAutoArrangeError(null), 5000);
        } finally {
            setAutoArrangeInProgressByDay((current) => ({ ...current, [date]: false }));
        }
    };

    const handleClearWeek = async () => {
        const weekAppointments = (await db.appointments
            .where("date")
            .between(weekStart, weekEnd, true, true)
            .toArray())
            .slice()
            .sort((a, b) =>
                a.date === b.date ? a.startTime.localeCompare(b.startTime) : a.date.localeCompare(b.date)
            );

        if (weekAppointments.length === 0) {
            setWeekActionError(null);
            setWeekActionMessage("No appointments to clear for this week.");
            setTimeout(() => setWeekActionMessage(null), 5000);
            return;
        }

        const confirmed = window.confirm(
            `Clear all ${weekAppointments.length} appointment${weekAppointments.length === 1 ? "" : "s"} from ${weekStart} to ${weekEnd}?`
        );
        if (!confirmed) {
            return;
        }

        setWeekActionInProgress(true);
        setWeekActionError(null);
        setWeekActionMessage(null);
        resetInteractionState();

        try {
            // The retry loop can issue up to 2N deletes; the batch dedupes by
            // target id keeping the first snapshot, which is the original state.
            beginUndoBatch(
                "clear-week",
                `Cleared ${weekAppointments.length} appointment${weekAppointments.length === 1 ? "" : "s"}`
            );

            let remainingAppointments = weekAppointments;
            for (let attempt = 0; attempt < 2 && remainingAppointments.length > 0; attempt += 1) {
                for (const appointment of remainingAppointments) {
                    await deleteAppointment(appointment.id);
                }

                remainingAppointments = await db.appointments
                    .where("date")
                    .between(weekStart, weekEnd, true, true)
                    .toArray();
            }

            endUndoBatch();

            await loadByRange(weekStart, weekEnd);
            triggerSync();

            if (remainingAppointments.length > 0) {
                setWeekActionError(
                    `Cleared most appointments, but ${remainingAppointments.length} still remained. Press Clear Week again to remove them.`
                );
            } else {
                setWeekActionMessage(
                    `Cleared ${weekAppointments.length} appointment${weekAppointments.length === 1 ? "" : "s"} for this week.`
                );
                setTimeout(() => setWeekActionMessage(null), 5000);
            }
        } catch (err) {
            abortUndoBatch();
            setWeekActionError(
                err instanceof Error ? err.message : "Failed to clear appointments for this week."
            );
        } finally {
            setWeekActionInProgress(false);
        }
    };

    return {
        weekActionInProgress,
        weekActionMessage,
        weekActionError,
        autoArrangeInProgressByDay,
        autoArrangeError,
        handleClearWeek,
        optimizePreview,
        prepareOptimizeDay,
        applyOptimizePreview,
        cancelOptimizePreview,
    };
}
