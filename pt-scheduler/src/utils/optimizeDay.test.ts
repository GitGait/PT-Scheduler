import { describe, expect, it } from "vitest";
import { planOptimizedDay } from "./optimizeDay";

const home = { lat: 40, lng: -75 };
// ~0.1 degree of latitude is ~6.9 miles, ~14 min at 30 mph.
const near = { lat: 40.05, lng: -75 };
const far = { lat: 40.2, lng: -75 };

describe("planOptimizedDay", () => {
    it("orders farthest first, starts at the earliest current time, and leaves drive gaps", () => {
        const plan = planOptimizedDay({
            movable: [
                { id: "near", startTime: "08:00", duration: 60, coords: near },
                { id: "far", startTime: "10:00", duration: 60, coords: far },
            ],
            pinnedCount: 0,
            blocked: [],
            home,
            dayEndMinutes: 20 * 60,
        });
        expect(plan.moves.map((m) => m.id)).toEqual(["far", "near"]);
        expect(plan.moves[0].newStartMinutes).toBe(8 * 60);
        // far ends 9:00; ~10 mi drive (~21 min) rounds up to 9:30
        expect(plan.moves[1].newStartMinutes).toBe(9 * 60 + 30);
        expect(plan.moves[1].driveMinutesBefore).toBeGreaterThan(15);
        expect(plan.totalDriveMinutes).toBe(plan.moves[1].driveMinutesBefore);
    });

    it("slides visits past pinned personal events and done visits", () => {
        const plan = planOptimizedDay({
            movable: [
                { id: "a", startTime: "09:00", duration: 60, coords: null },
                { id: "b", startTime: "13:00", duration: 60, coords: null },
            ],
            pinnedCount: 1,
            blocked: [{ start: 9 * 60 + 30, end: 11 * 60 }],
            home,
            dayEndMinutes: 20 * 60,
        });
        expect(plan.moves[0].newStartMinutes).toBe(11 * 60);
        expect(plan.moves[1].newStartMinutes).toBe(12 * 60);
        expect(plan.pinnedCount).toBe(1);
    });

    it("doesn't start before the given earliest minute", () => {
        const plan = planOptimizedDay({
            movable: [
                { id: "a", startTime: "09:00", duration: 30, coords: null },
                { id: "b", startTime: "15:00", duration: 30, coords: null },
            ],
            pinnedCount: 0,
            blocked: [],
            home,
            notBeforeMinutes: 13 * 60 + 5,
            dayEndMinutes: 20 * 60,
        });
        expect(plan.moves[0].newStartMinutes).toBe(13 * 60 + 15);
    });

    it("flags a day that would run past the end of the grid", () => {
        const plan = planOptimizedDay({
            movable: [
                { id: "a", startTime: "19:00", duration: 60, coords: null },
                { id: "b", startTime: "19:30", duration: 60, coords: null },
            ],
            pinnedCount: 0,
            blocked: [],
            home,
            dayEndMinutes: 20 * 60,
        });
        expect(plan.runsLate).toBe(true);
    });
});
