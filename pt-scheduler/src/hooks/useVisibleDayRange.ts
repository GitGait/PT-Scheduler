import { useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import type { Appointment, DayNote } from "../types";
import {
    getVisibleDayRange,
    timeStringToMinutes,
    SLOT_HEIGHT_PX,
    SLOT_MINUTES,
} from "../utils/scheduling";

/**
 * The hours the schedule grid shows: the normal day, stretched when a visit or
 * note on a displayed date falls outside it. When the first hour changes, the
 * scroll position moves along so the same times stay in view.
 */
export function useVisibleDayRange(params: {
    dates: string[];
    appointmentsByDay: Record<string, Appointment[]>;
    notesByDay: Record<string, DayNote[]>;
    scrollRef: RefObject<HTMLDivElement | null>;
    /** A scroll position waiting to be put back after a drag or reload. */
    pendingScrollRef: RefObject<{ top: number } | null>;
    zoomScale: number;
}): { dayStartMinutes: number; dayEndMinutes: number; timeSlots: number[] } {
    const { dates, appointmentsByDay, notesByDay, scrollRef, pendingScrollRef, zoomScale } = params;

    const { start, end } = useMemo(
        () =>
            getVisibleDayRange(
                dates.flatMap((date) => [
                    ...(appointmentsByDay[date] ?? []).map((a) => {
                        const from = timeStringToMinutes(a.startTime);
                        return { start: from, end: from + a.duration };
                    }),
                    ...(notesByDay[date] ?? [])
                        .filter((n) => n.startMinutes != null)
                        .map((n) => ({ start: n.startMinutes!, end: n.startMinutes! + SLOT_MINUTES })),
                ])
            ),
        [dates, appointmentsByDay, notesByDay]
    );

    const timeSlots = useMemo(() => {
        const slots: number[] = [];
        for (let minutes = start; minutes < end; minutes += SLOT_MINUTES) slots.push(minutes);
        return slots;
    }, [start, end]);

    // Chrome moves the scroll itself when rows are added above; with the shift
    // below that would count twice. Safari doesn't, so do it by hand for both.
    useLayoutEffect(() => {
        scrollRef.current?.style.setProperty("overflow-anchor", "none");
    }, [scrollRef]);

    const previousStartRef = useRef(start);
    useLayoutEffect(() => {
        const shiftPx = ((previousStartRef.current - start) / SLOT_MINUTES) * SLOT_HEIGHT_PX * zoomScale;
        previousStartRef.current = start;
        if (shiftPx === 0) return;
        // At the very top, stay there: that is where the early visit appears.
        const container = scrollRef.current;
        if (container && container.scrollTop > 0) container.scrollTop += shiftPx;
        const pending = pendingScrollRef.current;
        if (pending && pending.top > 0) pending.top = Math.max(0, pending.top + shiftPx);
    }, [start, zoomScale, scrollRef, pendingScrollRef]);

    return { dayStartMinutes: start, dayEndMinutes: end, timeSlots };
}
