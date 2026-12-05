import {
    calculateMilesBetweenCoordinates,
    estimateDriveMinutes,
    orderByFarthestFromHome,
    SLOT_MINUTES,
    timeStringToMinutes,
} from "./scheduling";

/**
 * Plans an "Optimize day" rearrangement without writing anything, so the
 * user can review it before it is applied.
 *
 * Rules:
 * - Only visits still "scheduled" move. Done, cancelled, no-show and on-hold
 *   visits, personal events and Google Calendar events stay where they are
 *   and are worked around.
 * - On today, visits that have already started stay put.
 * - Visits are ordered farthest-from-home first (the app's existing route
 *   rule), with a drive-time gap between stops, rounded up to 15 minutes.
 * - The day starts where the earliest movable visit starts now (not before
 *   the current time on today).
 */

export interface OptimizeVisit {
    id: string;
    startTime: string; // HH:MM
    duration: number;
    coords: { lat: number; lng: number } | null;
}

export interface BlockedInterval {
    start: number;
    end: number;
}

export interface OptimizeMove {
    id: string;
    oldStartMinutes: number;
    newStartMinutes: number;
    duration: number;
    driveMinutesBefore: number | null;
}

export interface OptimizePlan {
    moves: OptimizeMove[];
    totalDriveMinutes: number;
    pinnedCount: number;
    /** True if any visit would end after the visible day (8 PM). */
    runsLate: boolean;
}

const roundUpToSlot = (minutes: number) => Math.ceil(minutes / SLOT_MINUTES) * SLOT_MINUTES;

export function planOptimizedDay(params: {
    movable: OptimizeVisit[];
    pinnedCount: number;
    blocked: BlockedInterval[];
    home: { lat: number; lng: number };
    /** Earliest minute a visit may start (e.g. "now" on today). */
    notBeforeMinutes?: number;
    dayEndMinutes: number;
}): OptimizePlan {
    const { movable, blocked, home, dayEndMinutes } = params;
    if (movable.length === 0) {
        return { moves: [], totalDriveMinutes: 0, pinnedCount: params.pinnedCount, runsLate: false };
    }

    const withCoords = movable.filter(
        (v): v is OptimizeVisit & { coords: { lat: number; lng: number } } => v.coords !== null
    );
    const withoutCoords = movable.filter((v) => v.coords === null);
    const ordered = [
        ...orderByFarthestFromHome(
            withCoords.map((v) => ({ ...v, lat: v.coords.lat, lng: v.coords.lng })),
            home
        ),
        ...withoutCoords,
    ];

    const earliest = Math.min(...movable.map((v) => timeStringToMinutes(v.startTime)));
    let cursor = roundUpToSlot(Math.max(earliest, params.notBeforeMinutes ?? 0));
    const sortedBlocked = [...blocked].sort((a, b) => a.start - b.start);

    let previous: { lat: number; lng: number } | null = null;
    let totalDrive = 0;
    const moves: OptimizeMove[] = [];

    for (const visit of ordered) {
        let drive: number | null = null;
        if (previous && visit.coords) {
            drive = estimateDriveMinutes(calculateMilesBetweenCoordinates(previous, visit.coords));
            totalDrive += drive;
        }
        let start = roundUpToSlot(cursor + (drive ?? 0));
        // Slide past any pinned block this visit would overlap.
        let moved = true;
        while (moved) {
            moved = false;
            for (const block of sortedBlocked) {
                if (start < block.end && start + visit.duration > block.start) {
                    start = roundUpToSlot(block.end);
                    moved = true;
                }
            }
        }

        moves.push({
            id: visit.id,
            oldStartMinutes: timeStringToMinutes(visit.startTime),
            newStartMinutes: start,
            duration: visit.duration,
            driveMinutesBefore: drive,
        });
        cursor = start + visit.duration;
        if (visit.coords) previous = visit.coords;
    }

    return {
        moves,
        totalDriveMinutes: totalDrive,
        pinnedCount: params.pinnedCount,
        runsLate: moves.some((m) => m.newStartMinutes + m.duration > dayEndMinutes),
    };
}
