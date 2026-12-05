import type { Appointment } from "../../types";
import { computeOverlapLayout, type BlockLayout } from "../../utils/overlapLayout";

/**
 * Column layout for one day's chips. Cancelled and no-show visits still get
 * their own column (so nothing is hidden) but don't flag a conflict.
 */
export function layoutDayAppointments(
    appointments: Appointment[],
    getStartMinutes: (appointment: Appointment) => number,
    getDuration: (appointment: Appointment) => number
): Record<string, BlockLayout> {
    return computeOverlapLayout(
        appointments.map((appointment) => {
            const start = getStartMinutes(appointment);
            return {
                id: appointment.id,
                start,
                end: start + Math.max(1, getDuration(appointment)),
                countsForConflict:
                    appointment.status !== "cancelled" && appointment.status !== "no-show",
            };
        })
    );
}

/** CSS left/width for a chip in its overlap column. */
export function overlapChipPosition(layout: BlockLayout | undefined): {
    leftStyle: string;
    widthStyle: string;
} {
    if (!layout || layout.columns <= 1) {
        return { leftStyle: "4px", widthStyle: "calc(100% - 8px)" };
    }
    const widthPct = 100 / layout.columns;
    return {
        leftStyle: `calc(${layout.column * widthPct}% + 2px)`,
        widthStyle: `calc(${widthPct}% - 4px)`,
    };
}
