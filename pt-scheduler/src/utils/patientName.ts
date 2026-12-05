import type { Patient } from "../types";
import { appointmentDB } from "../db/operations";

interface NameablePatient {
    fullName: string;
    nicknames?: string[];
}

/**
 * Display name for an appointment chip.
 *
 * The nickname leads so it survives truncation — chips render the name on a
 * single `truncate` line, and a week column on a phone leaves only ~105px, so
 * whatever sits at the end of the string is the first thing ellipsed.
 */
export function formatPatientDisplayName(patient: NameablePatient): string {
    const nickname = (patient.nicknames ?? []).find((value) => value.trim().length > 0)?.trim();
    if (!nickname) {
        return patient.fullName;
    }
    // Redundant when the nickname is already a word in the full name —
    // `"Jane" Jane Doe` is noise, and matching.ts encourages entering these.
    const tokens = patient.fullName.toLowerCase().split(/\s+/);
    if (tokens.includes(nickname.toLowerCase())) {
        return patient.fullName;
    }
    return `"${nickname}" ${patient.fullName}`;
}

export interface PatientDeleteChoice {
    confirmed: boolean;
    deleteVisits: boolean;
}

function todayIso(): string {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Build the second prompt's text, or null when the patient has no visits. */
export function describeVisitsForDelete(
    patientName: string,
    visitDates: string[],
    today: string = todayIso()
): string | null {
    if (visitDates.length === 0) return null;
    const upcoming = visitDates.filter((date) => date >= today).length;
    const total = visitDates.length;
    const visitWord = total === 1 ? "visit" : "visits";
    const upcomingText = upcoming > 0 ? ` (${upcoming} today or later)` : "";
    return (
        `${patientName} has ${total} ${visitWord} on the schedule${upcomingText}.\n\n` +
        `OK = delete those visits too (also removes them from Google Calendar).\n` +
        `Cancel = keep the visits (they'll show as "Unknown Patient").`
    );
}

/**
 * Ask whether to delete a patient, then — if they have visits — whether to
 * delete those too. Deleting the patient alone used to leave every visit as
 * an "Unknown Patient" chip.
 */
export async function confirmPatientDelete(patient: Patient): Promise<PatientDeleteChoice> {
    const confirmed = window.confirm(
        `Are you sure you want to delete ${patient.fullName}? This cannot be undone.`
    );
    if (!confirmed) return { confirmed: false, deleteVisits: false };

    let visitDates: string[] = [];
    try {
        visitDates = (await appointmentDB.byPatient(patient.id)).map((a) => a.date);
    } catch {
        visitDates = [];
    }
    const prompt = describeVisitsForDelete(patient.fullName, visitDates);
    if (!prompt) return { confirmed: true, deleteVisits: false };
    return { confirmed: true, deleteVisits: window.confirm(prompt) };
}
