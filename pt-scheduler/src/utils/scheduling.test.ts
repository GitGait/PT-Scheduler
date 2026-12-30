import { describe, expect, it } from "vitest";
import { getVisibleDayRange, summarizeVisits } from "./scheduling";
import type { Appointment, AppointmentStatus } from "../types";

const visit = (id: string, date: string, startTime: string, status: AppointmentStatus = "scheduled") =>
    ({ id, date, startTime, status }) as Appointment;

describe("summarizeVisits", () => {
    const now = new Date("2026-03-10T12:00:00");

    it("finds the last and next visit around the current time", () => {
        const summary = summarizeVisits(
            [
                visit("later", "2026-03-20", "09:00"),
                visit("afternoon", "2026-03-10", "14:00"),
                visit("morning", "2026-03-10", "09:00"),
                visit("old", "2026-03-01", "09:00", "completed"),
            ],
            now
        );
        expect(summary.last?.id).toBe("morning");
        expect(summary.next?.id).toBe("afternoon");
        expect(summary.count).toBe(2);
    });

    it("ignores cancelled, no-show and on-hold visits", () => {
        const summary = summarizeVisits(
            [
                visit("a", "2026-03-09", "09:00", "cancelled"),
                visit("b", "2026-03-08", "09:00", "no-show"),
                visit("c", "2026-03-11", "09:00", "on-hold"),
            ],
            now
        );
        expect(summary).toEqual({ count: 0 });
    });
});

describe("getVisibleDayRange", () => {
    const at = (start: number, minutes = 45) => ({ start: start * 60, end: start * 60 + minutes });

    it("keeps 7:30 AM to 8 PM when everything fits", () => {
        expect(getVisibleDayRange([])).toEqual({ start: 450, end: 1200 });
        expect(getVisibleDayRange([at(7.5), at(19.25)])).toEqual({ start: 450, end: 1200 });
    });

    it("stretches to whole hours for early and late visits", () => {
        expect(getVisibleDayRange([at(6.5)])).toEqual({ start: 360, end: 1200 });
        expect(getVisibleDayRange([at(7.25)])).toEqual({ start: 420, end: 1200 });
        expect(getVisibleDayRange([at(19.5)])).toEqual({ start: 450, end: 1260 });
        expect(getVisibleDayRange([at(23.5, 60)])).toEqual({ start: 450, end: 1440 });
    });
});
