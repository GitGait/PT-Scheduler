import { describe, expect, it } from "vitest";
import { computeOverlapLayout } from "./overlapLayout";

describe("computeOverlapLayout", () => {
    it("gives a lone block the full width and no conflict", () => {
        const layout = computeOverlapLayout([{ id: "a", start: 540, end: 600 }]);
        expect(layout.a).toEqual({ column: 0, columns: 1, conflict: false });
    });

    it("puts visits that overlap but start at different times side by side", () => {
        const layout = computeOverlapLayout([
            { id: "a", start: 540, end: 600 },
            { id: "b", start: 570, end: 630 },
        ]);
        expect(layout.a).toMatchObject({ column: 0, columns: 2, conflict: true });
        expect(layout.b).toMatchObject({ column: 1, columns: 2, conflict: true });
    });

    it("reuses a column once it frees up and keeps back-to-back visits apart from conflicts", () => {
        const layout = computeOverlapLayout([
            { id: "long", start: 540, end: 720 },
            { id: "x", start: 540, end: 600 },
            { id: "y", start: 600, end: 660 },
        ]);
        expect(layout.long.column).toBe(0);
        expect(layout.x.column).toBe(1);
        expect(layout.y.column).toBe(1);
        expect(layout.y.columns).toBe(2);
        expect(layout.x.conflict && layout.y.conflict && layout.long.conflict).toBe(true);
    });

    it("treats touching visits as separate groups", () => {
        const layout = computeOverlapLayout([
            { id: "a", start: 540, end: 600 },
            { id: "b", start: 600, end: 660 },
        ]);
        expect(layout.a).toEqual({ column: 0, columns: 1, conflict: false });
        expect(layout.b).toEqual({ column: 0, columns: 1, conflict: false });
    });

    it("still gives a cancelled visit a column but doesn't flag a conflict", () => {
        const layout = computeOverlapLayout([
            { id: "a", start: 540, end: 600 },
            { id: "cancelled", start: 540, end: 600, countsForConflict: false },
        ]);
        expect(layout.a.columns).toBe(2);
        expect(layout.a.conflict).toBe(false);
        expect(layout.cancelled.conflict).toBe(false);
    });
});
