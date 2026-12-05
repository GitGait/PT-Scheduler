/**
 * Side-by-side layout for timed blocks that overlap, the way calendar apps
 * draw them: each run of overlapping blocks is split into columns, and each
 * block takes the first column that is free at its start time.
 */

export interface LayoutBlock {
    id: string;
    start: number; // minutes since midnight
    end: number; // minutes since midnight, exclusive
    /** Blocks that don't count as a clash (e.g. cancelled visits) still get a column. */
    countsForConflict?: boolean;
}

export interface BlockLayout {
    column: number;
    columns: number;
    /** True when this block overlaps another block that also counts. */
    conflict: boolean;
}

export function computeOverlapLayout(blocks: LayoutBlock[]): Record<string, BlockLayout> {
    const sorted = [...blocks].sort(
        (a, b) => a.start - b.start || b.end - a.end || a.id.localeCompare(b.id)
    );
    const result: Record<string, BlockLayout> = {};

    let cluster: LayoutBlock[] = [];
    let clusterEnd = -Infinity;
    let columnEnds: number[] = [];
    let columnOf: Record<string, number> = {};

    const flush = () => {
        const columns = Math.max(1, columnEnds.length);
        for (const block of cluster) {
            result[block.id] = { column: columnOf[block.id], columns, conflict: false };
        }
        cluster = [];
        columnEnds = [];
        columnOf = {};
    };

    for (const block of sorted) {
        if (cluster.length > 0 && block.start >= clusterEnd) {
            flush();
            clusterEnd = -Infinity;
        }
        let column = columnEnds.findIndex((end) => end <= block.start);
        if (column === -1) {
            column = columnEnds.length;
            columnEnds.push(block.end);
        } else {
            columnEnds[column] = block.end;
        }
        columnOf[block.id] = column;
        cluster.push(block);
        clusterEnd = Math.max(clusterEnd, block.end);
    }
    if (cluster.length > 0) flush();

    const counting = sorted.filter((block) => block.countsForConflict !== false);
    for (let i = 0; i < counting.length; i += 1) {
        for (let j = i + 1; j < counting.length; j += 1) {
            if (counting[j].start >= counting[i].end) break;
            result[counting[i].id].conflict = true;
            result[counting[j].id].conflict = true;
        }
    }

    return result;
}
