import { useEffect, useState } from "react";
import { appointmentDB } from "../db/operations";
import type { Appointment } from "../types";

/**
 * The visit being moved or copied. Usually it's in the loaded week, but after
 * switching weeks to place it (or restoring one from hold) it isn't, so fall
 * back to the database copy instead of silently losing it.
 */
export function usePlacementSource(
    id: string | null,
    appointments: Appointment[]
): Appointment | undefined {
    const live = id ? appointments.find((apt) => apt.id === id) : undefined;
    const [fetched, setFetched] = useState<Appointment | undefined>(undefined);

    useEffect(() => {
        if (!id || live) return;
        let cancelled = false;
        void appointmentDB.get(id).then((found) => {
            if (!cancelled) setFetched(found);
        });
        return () => {
            cancelled = true;
        };
    }, [id, live]);

    return live ?? (fetched && fetched.id === id ? fetched : undefined);
}
