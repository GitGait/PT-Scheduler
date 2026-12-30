/**
 * Google Sheets API integration for patient sync.
 */

import { getAccessToken } from "./auth";
import { fetchWithTimeout } from "./request";
import type { Patient, DayNote, DayNoteColor, VisitTypeDef, QuickNote } from "../types";
import { QUICK_NOTE_ID } from "../types";
import { BUILT_IN_VISIT_TYPE_CODES } from "../types";
import { sheetValuesSchema, spreadsheetMetadataSchema, parseWithSchema } from "../utils/validation";
import type { SpreadsheetMetadata } from "../utils/validation";
import {
    MAX_VISIT_TYPE_LABEL_LENGTH,
    VISIT_TYPE_CODE_REGEX,
    VISIT_TYPE_COLOR_REGEX,
} from "../utils/visitTypeCodes";
import { DEFAULT_VISIT_TYPE_CONFIG } from "../utils/visitTypeColors";

const SHEETS_API_BASE = "https://sheets.googleapis.com/v4/spreadsheets";
// Every write uses valueInputOption=RAW so Google keeps text exactly as typed.
// USER_ENTERED turns "12/5" into a date and "+1 555..." into a formula.
const ALT_CONTACT_ENTRY_SEPARATOR = ";";
const ALT_CONTACT_PART_SEPARATOR = "|";
const PATIENTS_SHEET_TITLE = "Patients";
const DISCHARGE_SHEET_TITLE = "Discharge";
const FOR_OTHER_PT_SHEET_TITLE = "For Other PT";
function getDefaultPatientsRange(): string {
    return `${PATIENTS_SHEET_TITLE}!A:${toColumnLetter(DEFAULT_PATIENT_HEADERS.length)}`;
}

type AlternateContact = Patient["alternateContacts"][number];

interface GoogleApiErrorPayload {
    error?: {
        code?: number;
        message?: string;
        status?: string;
    };
}

async function getSheetsErrorMessage(response: Response, fallback: string): Promise<string> {
    try {
        const payload = (await response.json()) as GoogleApiErrorPayload;
        const message = payload.error?.message;
        if (message) {
            return `${fallback}: ${message}`;
        }
    } catch {
        // Ignore parse errors and use fallback
    }

    return fallback;
}

export function parseAlternateContactsField(value: string): AlternateContact[] {
    if (!value.trim()) {
        return [];
    }

    const contacts: AlternateContact[] = [];
    const entries = value
        .split(ALT_CONTACT_ENTRY_SEPARATOR)
        .map((entry) => entry.trim())
        .filter(Boolean);

    for (const entry of entries) {
        const [firstName = "", phone = "", relationship = ""] = entry
            .split(ALT_CONTACT_PART_SEPARATOR)
            .map((part) => part.trim());

        if (!firstName || !phone) {
            continue;
        }

        if (relationship) {
            contacts.push({ firstName, phone, relationship });
        } else {
            contacts.push({ firstName, phone });
        }
    }

    return contacts;
}

export function serializeAlternateContactsField(contacts: AlternateContact[]): string {
    return contacts
        .filter((contact) => contact.firstName.trim() && contact.phone.trim())
        .map((contact) => {
            const firstName = contact.firstName.trim();
            const phone = contact.phone.trim();
            const relationship = contact.relationship?.trim();
            return relationship
                ? `${firstName}${ALT_CONTACT_PART_SEPARATOR}${phone}${ALT_CONTACT_PART_SEPARATOR}${relationship}`
                : `${firstName}${ALT_CONTACT_PART_SEPARATOR}${phone}`;
        })
        .join(`${ALT_CONTACT_ENTRY_SEPARATOR} `);
}

const PHONE_ENTRY_SEPARATOR = ";";
const PHONE_LABEL_SEPARATOR = ":";

/** Serialize additional phone numbers (index 1+) to "Label:Number; Label:Number" format */
export function serializeAdditionalPhonesField(
    phoneNumbers: Patient["phoneNumbers"]
): string {
    if (phoneNumbers.length <= 1) return "";
    return phoneNumbers
        .slice(1)
        .map((entry) => {
            const label = entry.label?.trim();
            const number = entry.number.trim();
            if (!number) return "";
            return label ? `${label}${PHONE_LABEL_SEPARATOR}${number}` : number;
        })
        .filter(Boolean)
        .join(`${PHONE_ENTRY_SEPARATOR} `);
}

/** Parse "Label:Number; Number; Label:Number" into PhoneEntry[] (excludes primary) */
export function parseAdditionalPhonesField(
    value: string
): { number: string; label?: string }[] {
    if (!value.trim()) return [];
    return value
        .split(PHONE_ENTRY_SEPARATOR)
        .map((entry) => {
            const trimmed = entry.trim();
            if (!trimmed) return null;
            const colonIndex = trimmed.indexOf(PHONE_LABEL_SEPARATOR);
            if (colonIndex > 0) {
                const label = trimmed.slice(0, colonIndex).trim();
                const number = trimmed.slice(colonIndex + 1).trim();
                if (!number) return null;
                return label ? { number, label } : { number };
            }
            return { number: trimmed };
        })
        .filter((entry): entry is { number: string; label?: string } => entry !== null);
}

/**
 * Fetch patients from the Patients tab of a Google Sheet.
 */
export async function fetchPatientsFromSheet(
    spreadsheetId: string,
    range = getDefaultPatientsRange()
): Promise<Patient[]> {
    return (await fetchPatientSnapshotFromSheet(spreadsheetId, range)).patients;
}

export interface PatientSheetSnapshot {
    patients: Patient[];
    /**
     * Statuses whose tab (Discharge / For Other PT) could not be read. Local
     * patients with these statuses must not be deleted by reconcile.
     */
    missingStatuses: Patient["status"][];
}

/**
 * Like fetchPatientsFromSheet, but also reports which tabs were missing.
 * Throws when the main Patients tab is missing (e.g. it was renamed), so a
 * sync never reads that as "every patient was deleted".
 */
export async function fetchPatientSnapshotFromSheet(
    spreadsheetId: string,
    range = getDefaultPatientsRange()
): Promise<PatientSheetSnapshot> {
    const missingStatuses: Patient["status"][] = [];
    const token = await getAccessToken();
    if (!token) {
        throw new Error("Not authenticated");
    }

    const allPatients = new Map<string, Patient>();

    const loadTabPatients = async (
        sheetTitle: string,
        forcedStatus?: Patient["status"]
    ): Promise<void> => {
        const rows = await fetchSheetValuesOrMissing(spreadsheetId, token, toPatientRange(sheetTitle));
        if (rows === null) {
            if (!forcedStatus) {
                throw new Error(
                    `Couldn't find the "${sheetTitle}" tab in your Google Sheet. Patient sync is paused so no patients are removed. Rename the tab back to "${sheetTitle}".`
                );
            }
            missingStatuses.push(forcedStatus);
            return;
        }
        if (rows.length < 2) {
            return;
        }

        const headers = rows[0];
        // Without these columns every row parses as "no patient", which would
        // look like the whole tab had been deleted.
        if (findHeaderIndex(headers, ["id"]) < 0 || findHeaderIndex(headers, ["fullname", "name"]) < 0) {
            throw new Error(
                `The "${sheetTitle}" tab is missing its "id" or "fullName" column header. Patient sync is paused so no patients are removed. Restore the header row.`
            );
        }
        for (let i = 1; i < rows.length; i++) {
            const row = rows[i];
            const patient = parsePatientRow(headers, row, forcedStatus);
            if (!patient) {
                continue;
            }

            const existing = allPatients.get(patient.id);
            if (!existing) {
                allPatients.set(patient.id, patient);
                continue;
            }

            // If duplicate appears across tabs, prefer discharged record.
            if (patient.status === "discharged" && existing.status !== "discharged") {
                allPatients.set(patient.id, patient);
            }
        }
    };

    if (range !== getDefaultPatientsRange()) {
        const rows = await fetchSheetValuesOrMissing(spreadsheetId, token, toPatientRange(range));
        if (rows === null) {
            throw new Error(`Couldn't read "${range}" from your Google Sheet. Patient sync is paused.`);
        }
        if (rows.length < 2) {
            return { patients: [], missingStatuses };
        }
        const headers = rows[0];
        for (let i = 1; i < rows.length; i++) {
            const patient = parsePatientRow(headers, rows[i]);
            if (patient) {
                allPatients.set(patient.id, patient);
            }
        }
        return { patients: [...allPatients.values()], missingStatuses };
    }

    await loadTabPatients(PATIENTS_SHEET_TITLE);
    await loadTabPatients(DISCHARGE_SHEET_TITLE, "discharged");
    await loadTabPatients(FOR_OTHER_PT_SHEET_TITLE, "for-other-pt");

    return { patients: [...allPatients.values()], missingStatuses };
}

/**
 * Upsert a patient to the Patients sheet.
 */
export async function upsertPatientToSheet(
    spreadsheetId: string,
    patient: Patient
): Promise<void> {
    await syncPatientToSheetByStatus(spreadsheetId, patient);
}

/**
 * Update a patient row in the Patients sheet by finding and updating the existing row.
 */
export async function updatePatientInSheet(
    spreadsheetId: string,
    patient: Patient
): Promise<void> {
    await syncPatientToSheetByStatus(spreadsheetId, patient);
}

/**
 * Upsert patient into status-appropriate tab and remove from the opposite tab.
 */
export async function syncPatientToSheetByStatus(
    spreadsheetId: string,
    patient: Patient
): Promise<void> {
    const token = await getAccessToken();
    if (!token) {
        throw new Error("Not authenticated");
    }

    const allTabs = [PATIENTS_SHEET_TITLE, DISCHARGE_SHEET_TITLE, FOR_OTHER_PT_SHEET_TITLE];
    let targetTitle: string;
    if (patient.status === "discharged") {
        targetTitle = DISCHARGE_SHEET_TITLE;
    } else if (patient.status === "for-other-pt") {
        targetTitle = FOR_OTHER_PT_SHEET_TITLE;
    } else {
        targetTitle = PATIENTS_SHEET_TITLE;
    }

    await upsertPatientToNamedSheet(spreadsheetId, token, targetTitle, patient);
    for (const tab of allTabs) {
        if (tab !== targetTitle) {
            await deletePatientRowsByIdsInSheet(spreadsheetId, token, tab, [patient.id]);
        }
    }
}

/**
 * Delete all rows in Patients sheet whose ID column matches any of the provided patient IDs.
 * Returns number of rows removed.
 */
export async function deletePatientsFromSheetByIds(
    spreadsheetId: string,
    patientIds: string[]
): Promise<number> {
    const normalizedIds = new Set(
        patientIds.map((id) => id.trim()).filter(Boolean)
    );
    if (normalizedIds.size === 0) {
        return 0;
    }

    const token = await getAccessToken();
    if (!token) {
        throw new Error("Not authenticated");
    }

    const idList = [...normalizedIds];
    const removedFromPatients = await deletePatientRowsByIdsInSheet(
        spreadsheetId,
        token,
        PATIENTS_SHEET_TITLE,
        idList
    );
    const removedFromDischarge = await deletePatientRowsByIdsInSheet(
        spreadsheetId,
        token,
        DISCHARGE_SHEET_TITLE,
        idList
    );
    const removedFromForOtherPt = await deletePatientRowsByIdsInSheet(
        spreadsheetId,
        token,
        FOR_OTHER_PT_SHEET_TITLE,
        idList
    );
    return removedFromPatients + removedFromDischarge + removedFromForOtherPt;
}

/**
 * Remove duplicate rows from Patients sheet using ID/name/phone/address keys.
 * Returns number of rows removed.
 */
// TODO: batch these API calls to avoid rate limiting
export async function removeDuplicatePatientRowsInSheet(
    spreadsheetId: string
): Promise<number> {
    const token = await getAccessToken();
    if (!token) {
        throw new Error("Not authenticated");
    }

    const inPatients = await removeDuplicateRowsInSinglePatientSheet(
        spreadsheetId,
        token,
        PATIENTS_SHEET_TITLE
    );
    const inDischarge = await removeDuplicateRowsInSinglePatientSheet(
        spreadsheetId,
        token,
        DISCHARGE_SHEET_TITLE
    );
    const inForOtherPt = await removeDuplicateRowsInSinglePatientSheet(
        spreadsheetId,
        token,
        FOR_OTHER_PT_SHEET_TITLE
    );

    // If same ID exists in both tabs, keep discharged copy and remove active-tab copy.
    const dischargeIds = await getPatientIdsInSheet(spreadsheetId, token, DISCHARGE_SHEET_TITLE);
    const removedFromPatients = await deletePatientRowsByIdsInSheet(
        spreadsheetId,
        token,
        PATIENTS_SHEET_TITLE,
        [...dischargeIds]
    );

    // Also remove For Other PT IDs from the Patients tab.
    const forOtherPtIds = await getPatientIdsInSheet(spreadsheetId, token, FOR_OTHER_PT_SHEET_TITLE);
    const removedFromPatientsForOtherPt = await deletePatientRowsByIdsInSheet(
        spreadsheetId,
        token,
        PATIENTS_SHEET_TITLE,
        [...forOtherPtIds]
    );

    return inPatients + inDischarge + inForOtherPt + removedFromPatients + removedFromPatientsForOtherPt;
}

/**
 * Parse a spreadsheet row into a Patient object.
 */
function parsePatientRow(
    headers: string[],
    row: string[],
    forcedStatus?: Patient["status"]
): Patient | null {
    const getValue = (header: string) => {
        const index = headers.findIndex((h) => h.toLowerCase() === header.toLowerCase());
        return index >= 0 ? row[index] || "" : "";
    };

    const id = getValue("id");
    const fullName = getValue("fullName") || getValue("name");
    const validStatuses = ["active", "evaluation", "discharged", "for-other-pt"] as const;
    const rawStatus = getValue("status");
    const parsedStatus: Patient["status"] = validStatuses.includes(rawStatus as typeof validStatuses[number])
        ? (rawStatus as Patient["status"])
        : "active";

    if (!id || !fullName) {
        return null;
    }

    const forOtherPtAtRaw = getValue("forOtherPtAt");
    const forOtherPtAtDate = forOtherPtAtRaw ? new Date(forOtherPtAtRaw) : undefined;

    return {
        id,
        fullName,
        nicknames: getValue("nicknames").split(",").map((n) => n.trim()).filter(Boolean),
        phoneNumbers: (() => {
            const primary = getValue("phone");
            const additional = parseAdditionalPhonesField(
                getValue("additionalPhones") || getValue("additionalphones")
            );
            const entries: { number: string; label?: string }[] = [];
            if (primary.trim()) entries.push({ number: primary.trim() });
            entries.push(...additional);
            return entries;
        })(),
        alternateContacts: parseAlternateContactsField(
            getValue("alternateContacts") || getValue("alternateContact")
        ),
        address: getValue("address"),
        facilityName: getValue("facilityName") || getValue("facility") || undefined,
        lat: parseFloat(getValue("lat")) || undefined,
        lng: parseFloat(getValue("lng")) || undefined,
        email: getValue("email") || undefined,
        status: forcedStatus ?? parsedStatus,
        notes: getValue("notes"),
        forOtherPtAt: forOtherPtAtDate && !isNaN(forOtherPtAtDate.getTime()) ? forOtherPtAtDate : undefined,
        createdAt: new Date(),
        updatedAt: new Date(),
    };
}

function normalizeHeader(value: string): string {
    return value.replace(/\uFEFF/g, "").trim().toLowerCase();
}

function findHeaderIndex(headers: string[], aliases: string[]): number {
    const normalizedAliases = aliases.map((alias) => alias.toLowerCase());
    return headers.findIndex((header) => normalizedAliases.includes(normalizeHeader(header)));
}

function normalizeNameForDedup(value: string): string {
    const tokens = value
        .toLowerCase()
        .replace(/[^a-z\s]/g, " ")
        .split(/\s+/)
        .filter(Boolean);

    if (tokens.length === 0) {
        return "";
    }
    if (tokens.length === 1) {
        return tokens[0];
    }
    return `${tokens[0]} ${tokens[tokens.length - 1]}`;
}

function normalizePhoneForDedup(value: string): string {
    const digits = value.replace(/\D/g, "");
    if (digits.length === 11 && digits.startsWith("1")) {
        return digits.slice(1);
    }
    return digits;
}

function normalizeAddressForDedup(value: string): string {
    return value
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function buildSheetPatientDedupKeys(input: {
    id: string;
    fullName: string;
    phone: string;
    address: string;
}): string[] {
    const keys: string[] = [];
    const id = input.id.trim();
    const name = normalizeNameForDedup(input.fullName);
    const phone = normalizePhoneForDedup(input.phone);
    const address = normalizeAddressForDedup(input.address);

    if (id) {
        keys.push(`id:${id}`);
    }
    if (name && phone) {
        keys.push(`name_phone:${name}|${phone}`);
    }
    if (name && address) {
        keys.push(`name_address:${name}|${address}`);
    }
    if (name && (!phone || !address)) {
        keys.push(`name_partial:${name}`);
    }
    if (name && !phone && !address) {
        keys.push(`name_only:${name}`);
    }

    return keys;
}

const DEFAULT_PATIENT_HEADERS = [
    "id",
    "fullName",
    "nicknames",
    "phone",
    "alternateContacts",
    "address",
    "facilityName",
    "lat",
    "lng",
    "status",
    "notes",
    "forOtherPtAt",
    "additionalPhones",
];

async function upsertPatientToNamedSheet(
    spreadsheetId: string,
    token: string,
    sheetTitle: string,
    patient: Patient
): Promise<void> {
    await ensurePatientSheetExists(spreadsheetId, token, sheetTitle);
    await ensureSheetHeaders(spreadsheetId, token, sheetTitle, DEFAULT_PATIENT_HEADERS);
    const rows = await fetchPatientSheetRows(spreadsheetId, token, sheetTitle, true);

    const headers = rows[0] ?? DEFAULT_PATIENT_HEADERS;
    const idIndex = findHeaderIndex(headers, ["id"]);
    if (idIndex < 0) {
        throw new Error(`ID column not found in ${sheetTitle} sheet`);
    }

    const effectiveHeaders = rows[0] ?? DEFAULT_PATIENT_HEADERS;
    const rowValues = buildPatientRowForHeaders(effectiveHeaders, patient);

    let rowIndex = -1;
    for (let i = 1; i < rows.length; i++) {
        if ((rows[i][idIndex] ?? "").trim() === patient.id) {
            rowIndex = i + 1;
            break;
        }
    }

    if (rowIndex >= 0) {
        const endCol = toColumnLetter(Math.max(effectiveHeaders.length, DEFAULT_PATIENT_HEADERS.length));
        const updateUrl = `${SHEETS_API_BASE}/${spreadsheetId}/values/${encodeURIComponent(
            `${sheetTitle}!A${rowIndex}:${endCol}${rowIndex}`
        )}?valueInputOption=RAW`;
        const updateResponse = await fetchWithTimeout(updateUrl, {
            method: "PUT",
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ values: [rowValues] }),
        });
        if (!updateResponse.ok) {
            const fallback = `Sheets API error (${updateResponse.status})`;
            throw new Error(await getSheetsErrorMessage(updateResponse, fallback));
        }
        return;
    }

    const appendUrl = `${SHEETS_API_BASE}/${spreadsheetId}/values/${encodeURIComponent(
        `${sheetTitle}!A:${toColumnLetter(Math.max(effectiveHeaders.length, DEFAULT_PATIENT_HEADERS.length))}`
    )}:append?valueInputOption=RAW`;
    const appendResponse = await fetchWithTimeout(appendUrl, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ values: [rowValues] }),
    });
    if (!appendResponse.ok) {
        const fallback = `Sheets API error (${appendResponse.status})`;
        throw new Error(await getSheetsErrorMessage(appendResponse, fallback));
    }
}

async function deletePatientRowsByIdsInSheet(
    spreadsheetId: string,
    token: string,
    sheetTitle: string,
    patientIds: string[]
): Promise<number> {
    const normalizedIds = new Set(patientIds.map((id) => id.trim()).filter(Boolean));
    if (normalizedIds.size === 0) {
        return 0;
    }

    const rows = await fetchPatientSheetRows(spreadsheetId, token, sheetTitle, false);
    if (rows.length < 2) {
        return 0;
    }

    const headers = rows[0];
    const idIndex = findHeaderIndex(headers, ["id"]);
    if (idIndex < 0) {
        return 0;
    }

    const rowIndicesToDelete: number[] = [];
    for (let i = 1; i < rows.length; i++) {
        const patientId = (rows[i][idIndex] ?? "").trim();
        if (patientId && normalizedIds.has(patientId)) {
            rowIndicesToDelete.push(i + 1);
        }
    }

    try {
        await deletePatientSheetRows(spreadsheetId, token, sheetTitle, rowIndicesToDelete);
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`Failed to delete ${rowIndicesToDelete.length} rows from ${sheetTitle}:`, err);
        throw new Error(`Failed to delete rows from ${sheetTitle}: ${message}. Some rows may have been deleted.`);
    }

    return rowIndicesToDelete.length;
}

async function removeDuplicateRowsInSinglePatientSheet(
    spreadsheetId: string,
    token: string,
    sheetTitle: string
): Promise<number> {
    const rows = await fetchPatientSheetRows(spreadsheetId, token, sheetTitle, false);
    if (rows.length < 2) {
        return 0;
    }

    const headers = rows[0];
    const idIndex = findHeaderIndex(headers, ["id"]);
    const nameIndex = findHeaderIndex(headers, ["fullname", "name"]);
    const phoneIndex = findHeaderIndex(headers, ["phone", "phonenumber"]);
    const addressIndex = findHeaderIndex(headers, ["address", "homeaddress", "streetaddress"]);

    const seenKeys = new Set<string>();
    const rowIndicesToDelete: number[] = [];

    for (let i = 1; i < rows.length; i++) {
        const row = rows[i];
        const keys = buildSheetPatientDedupKeys({
            id: idIndex >= 0 ? row[idIndex] ?? "" : "",
            fullName: nameIndex >= 0 ? row[nameIndex] ?? "" : "",
            phone: phoneIndex >= 0 ? row[phoneIndex] ?? "" : "",
            address: addressIndex >= 0 ? row[addressIndex] ?? "" : "",
        });
        if (keys.length === 0) {
            continue;
        }

        const isDuplicate = keys.some((key) => seenKeys.has(key));
        if (isDuplicate) {
            rowIndicesToDelete.push(i + 1);
            continue;
        }

        for (const key of keys) {
            seenKeys.add(key);
        }
    }

    await deletePatientSheetRows(spreadsheetId, token, sheetTitle, rowIndicesToDelete);
    return rowIndicesToDelete.length;
}

async function getPatientIdsInSheet(
    spreadsheetId: string,
    token: string,
    sheetTitle: string
): Promise<Set<string>> {
    const rows = await fetchPatientSheetRows(spreadsheetId, token, sheetTitle, false);
    if (rows.length < 2) {
        return new Set<string>();
    }

    const headers = rows[0];
    const idIndex = findHeaderIndex(headers, ["id"]);
    if (idIndex < 0) {
        return new Set<string>();
    }

    const ids = new Set<string>();
    for (let i = 1; i < rows.length; i++) {
        const id = (rows[i][idIndex] ?? "").trim();
        if (id) {
            ids.add(id);
        }
    }
    return ids;
}

function buildPatientRowForHeaders(headers: string[], patient: Patient): string[] {
    const normalizedHeaders = headers.length > 0 ? headers : DEFAULT_PATIENT_HEADERS;
    const row = new Array(normalizedHeaders.length).fill("");

    const setCell = (aliases: string[], value: string) => {
        const index = findHeaderIndex(normalizedHeaders, aliases);
        if (index >= 0) {
            row[index] = value;
        }
    };

    setCell(["id"], patient.id);
    setCell(["fullname", "name"], patient.fullName);
    setCell(["nicknames"], patient.nicknames.join(", "));
    setCell(["phone", "phonenumber"], patient.phoneNumbers[0]?.number ?? "");
    setCell(["additionalphones"], serializeAdditionalPhonesField(patient.phoneNumbers));
    setCell(["alternatecontacts", "alternatecontact"], serializeAlternateContactsField(patient.alternateContacts));
    setCell(["address"], patient.address);
    setCell(["facilityname", "facility"], patient.facilityName || "");
    setCell(["lat", "latitude"], patient.lat?.toString() || "");
    setCell(["lng", "longitude", "long"], patient.lng?.toString() || "");
    setCell(["status"], patient.status);
    setCell(["notes"], patient.notes || "");
    setCell(["email"], patient.email || "");
    setCell(["forotherptat"], patient.forOtherPtAt ? patient.forOtherPtAt.toISOString() : "");

    return row;
}

async function ensurePatientSheetExists(
    spreadsheetId: string,
    token: string,
    sheetTitle: string
): Promise<void> {
    await getSheetIdByTitle(spreadsheetId, token, sheetTitle, true);
}

/**
 * Ensure a tab has the expected header row, appending any missing columns
 * rather than overwriting what's there. Shared by the Patients and Visit Types
 * tabs — both need the diff-and-append behaviour, not a blind overwrite.
 */
async function ensureSheetHeaders(
    spreadsheetId: string,
    token: string,
    sheetTitle: string,
    defaultHeaders: string[]
): Promise<void> {
    const range = `${sheetTitle}!A:${toColumnLetter(defaultHeaders.length)}`;
    const rows = await fetchPatientSheetRows(spreadsheetId, token, range, false);
    if (rows.length > 0 && rows[0].some((cell) => cell.trim() !== "")) {
        // Headers exist — check for missing columns and append them
        const existingHeaders = rows[0].map((h) => h.trim().toLowerCase());
        const missing = defaultHeaders.filter(
            (h) => !existingHeaders.includes(h.toLowerCase())
        );
        if (missing.length > 0) {
            const startCol = toColumnLetter(existingHeaders.length + 1);
            const endCol = toColumnLetter(existingHeaders.length + missing.length);
            const writeUrl = `${SHEETS_API_BASE}/${spreadsheetId}/values/${encodeURIComponent(
                `${sheetTitle}!${startCol}1:${endCol}1`
            )}?valueInputOption=RAW`;
            const response = await fetchWithTimeout(writeUrl, {
                method: "PUT",
                headers: {
                    Authorization: `Bearer ${token}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ values: [missing] }),
            });
            if (!response.ok) {
                console.warn("Failed to append missing sheet headers:", missing);
            }
        }
        return;
    }

    const writeUrl = `${SHEETS_API_BASE}/${spreadsheetId}/values/${encodeURIComponent(
        `${sheetTitle}!A1:${toColumnLetter(defaultHeaders.length)}1`
    )}?valueInputOption=RAW`;
    const response = await fetchWithTimeout(writeUrl, {
        method: "PUT",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ values: [defaultHeaders] }),
    });

    if (!response.ok) {
        const fallback = `Sheets API error (${response.status})`;
        throw new Error(await getSheetsErrorMessage(response, fallback));
    }
}

/**
 * Read a range. Returns `null` when the tab doesn't exist (400/404), so callers
 * can tell "tab missing or renamed" apart from "tab is empty". Treating a
 * missing tab as empty makes reconcile delete everything that came from it.
 */
async function fetchSheetValuesOrMissing(
    spreadsheetId: string,
    token: string,
    range: string
): Promise<string[][] | null> {
    const fetchUrl = `${SHEETS_API_BASE}/${spreadsheetId}/values/${encodeURIComponent(range)}`;
    const response = await fetchWithTimeout(fetchUrl, {
        headers: { Authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
        if (response.status === 400 || response.status === 404) {
            return null;
        }
        const fallback = `Sheets API error (${response.status})`;
        throw new Error(await getSheetsErrorMessage(response, fallback));
    }

    const raw = await response.json();
    const payload = parseWithSchema(sheetValuesSchema, raw, "Sheets values response");
    return payload.values ?? [];
}

function toPatientRange(sheetOrRange: string): string {
    return sheetOrRange.includes("!")
        ? sheetOrRange
        : `${sheetOrRange}!A:${toColumnLetter(DEFAULT_PATIENT_HEADERS.length)}`;
}

async function fetchPatientSheetRows(
    spreadsheetId: string,
    token: string,
    sheetOrRange: string,
    throwIfMissing = true
): Promise<string[][]> {
    const rows = await fetchSheetValuesOrMissing(spreadsheetId, token, toPatientRange(sheetOrRange));
    if (rows === null) {
        if (!throwIfMissing) return [];
        throw new Error(`Sheet tab not found: ${sheetOrRange}`);
    }
    return rows;
}

async function getSheetIdByTitle(
    spreadsheetId: string,
    token: string,
    sheetTitle: string,
    createIfMissing = false
): Promise<number | null> {
    const metadata = await fetchSpreadsheetMetadata(spreadsheetId, token);
    const existing = metadata.sheets?.find((sheet) => sheet.properties?.title === sheetTitle);
    const existingId = existing?.properties?.sheetId;
    if (typeof existingId === "number") {
        return existingId;
    }

    if (!createIfMissing) {
        return null;
    }

    const response = await fetchWithTimeout(`${SHEETS_API_BASE}/${spreadsheetId}:batchUpdate`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            requests: [{ addSheet: { properties: { title: sheetTitle } } }],
        }),
    });
    if (!response.ok) {
        const fallback = `Sheets API error (${response.status})`;
        throw new Error(await getSheetsErrorMessage(response, fallback));
    }

    const refreshed = await fetchSpreadsheetMetadata(spreadsheetId, token);
    const created = refreshed.sheets?.find((sheet) => sheet.properties?.title === sheetTitle);
    const createdId = created?.properties?.sheetId;
    if (typeof createdId !== "number") {
        throw new Error(`Failed to create ${sheetTitle} sheet`);
    }
    return createdId;
}

async function fetchSpreadsheetMetadata(
    spreadsheetId: string,
    token: string
): Promise<SpreadsheetMetadata> {
    const metadataUrl = `${SHEETS_API_BASE}/${spreadsheetId}?fields=sheets.properties(sheetId,title)`;
    const response = await fetchWithTimeout(metadataUrl, {
        headers: { Authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
        const fallback = `Sheets API error (${response.status})`;
        throw new Error(await getSheetsErrorMessage(response, fallback));
    }

    const raw = await response.json();
    const parsed = parseWithSchema(spreadsheetMetadataSchema, raw, "Spreadsheet metadata response");
    return { sheets: parsed.sheets ?? [] };
}

async function deletePatientSheetRows(
    spreadsheetId: string,
    token: string,
    sheetTitle: string,
    rowIndices1Based: number[]
): Promise<void> {
    if (rowIndices1Based.length === 0) {
        return;
    }

    const sheetId = await getSheetIdByTitle(spreadsheetId, token, sheetTitle, false);
    if (sheetId === null) {
        return;
    }

    const requests = [...rowIndices1Based]
        .sort((a, b) => b - a)
        .map((rowIndex) => ({
            deleteDimension: {
                range: {
                    sheetId,
                    dimension: "ROWS",
                    startIndex: rowIndex - 1,
                    endIndex: rowIndex,
                },
            },
        }));

    const response = await fetchWithTimeout(`${SHEETS_API_BASE}/${spreadsheetId}:batchUpdate`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ requests }),
    }, 60_000);

    if (!response.ok) {
        const fallback = `Sheets API error (${response.status})`;
        throw new Error(await getSheetsErrorMessage(response, fallback));
    }
}

function toColumnLetter(index1Based: number): string {
    let n = Math.max(1, index1Based);
    let result = "";
    while (n > 0) {
        const rem = (n - 1) % 26;
        result = String.fromCharCode(65 + rem) + result;
        n = Math.floor((n - 1) / 26);
    }
    return result;
}

// =============================================================================
// Day Notes Sheet Sync
// =============================================================================

const DAY_NOTES_SHEET_TITLE = "Day Notes";
const DEFAULT_DAYNOTE_HEADERS = [
    "id",
    "date",
    "text",
    "color",
    "startMinutes",
    "createdAt",
    "updatedAt",
];

const VALID_DAY_NOTE_COLORS: DayNoteColor[] = ["yellow", "blue", "green", "pink", "purple", "orange"];

function parseDayNoteRow(headers: string[], row: string[]): DayNote | null {
    const getValue = (header: string) => {
        const index = headers.findIndex((h) => h.toLowerCase() === header.toLowerCase());
        return index >= 0 ? row[index] || "" : "";
    };

    const id = getValue("id");
    const date = getValue("date");
    if (!id || !date) {
        return null;
    }

    const colorRaw = getValue("color");
    const color: DayNoteColor = VALID_DAY_NOTE_COLORS.includes(colorRaw as DayNoteColor)
        ? (colorRaw as DayNoteColor)
        : "yellow";

    const startMinutesRaw = getValue("startMinutes");
    const startMinutes = startMinutesRaw ? parseInt(startMinutesRaw, 10) : undefined;

    const createdAtRaw = getValue("createdAt");
    const updatedAtRaw = getValue("updatedAt");

    return {
        id,
        date,
        text: getValue("text"),
        color,
        startMinutes: Number.isFinite(startMinutes) ? startMinutes : undefined,
        createdAt: createdAtRaw ? new Date(createdAtRaw) : new Date(),
        updatedAt: updatedAtRaw ? new Date(updatedAtRaw) : new Date(),
    };
}

function buildDayNoteRowForHeaders(headers: string[], note: DayNote): string[] {
    const normalizedHeaders = headers.length > 0 ? headers : DEFAULT_DAYNOTE_HEADERS;
    const row = new Array(normalizedHeaders.length).fill("");

    const setCell = (aliases: string[], value: string) => {
        const index = findHeaderIndex(normalizedHeaders, aliases);
        if (index >= 0) {
            row[index] = value;
        }
    };

    setCell(["id"], note.id);
    setCell(["date"], note.date);
    setCell(["text"], note.text);
    setCell(["color"], note.color);
    setCell(["startminutes"], note.startMinutes?.toString() ?? "");
    setCell(["createdat"], note.createdAt.toISOString());
    setCell(["updatedat"], note.updatedAt.toISOString());

    return row;
}

const DAY_NOTES_RANGE = `${DAY_NOTES_SHEET_TITLE}!A:G`;

async function fetchDayNoteSheetRows(
    spreadsheetId: string,
    token: string,
    throwIfMissing = true
): Promise<string[][]> {
    const rows = await fetchSheetValuesOrMissing(spreadsheetId, token, DAY_NOTES_RANGE);
    if (rows === null) {
        if (!throwIfMissing) return [];
        throw new Error(`Sheet tab not found: ${DAY_NOTES_SHEET_TITLE}`);
    }
    return rows;
}

async function ensureDayNoteSheetExists(spreadsheetId: string, token: string): Promise<void> {
    await getSheetIdByTitle(spreadsheetId, token, DAY_NOTES_SHEET_TITLE, true);
}

async function ensureDayNoteSheetHeaders(spreadsheetId: string, token: string): Promise<void> {
    const rows = await fetchDayNoteSheetRows(spreadsheetId, token, false);
    if (rows.length > 0 && rows[0].some((cell) => cell.trim() !== "")) {
        return;
    }

    const writeUrl = `${SHEETS_API_BASE}/${spreadsheetId}/values/${encodeURIComponent(
        `${DAY_NOTES_SHEET_TITLE}!A1:${toColumnLetter(DEFAULT_DAYNOTE_HEADERS.length)}1`
    )}?valueInputOption=RAW`;
    const response = await fetchWithTimeout(writeUrl, {
        method: "PUT",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ values: [DEFAULT_DAYNOTE_HEADERS] }),
    });

    if (!response.ok) {
        const fallback = `Sheets API error (${response.status})`;
        throw new Error(await getSheetsErrorMessage(response, fallback));
    }
}

/**
 * Fetch all day notes from the "Day Notes" tab of a Google Sheet.
 */
/** Returns `null` when the Day Notes tab is missing, so the caller skips reconcile. */
export async function fetchDayNotesFromSheet(spreadsheetId: string): Promise<DayNote[] | null> {
    const token = await getAccessToken();
    if (!token) {
        throw new Error("Not authenticated");
    }

    const rows = await fetchSheetValuesOrMissing(spreadsheetId, token, DAY_NOTES_RANGE);
    if (rows === null) {
        return null;
    }
    if (rows.length < 2) {
        return [];
    }

    const headers = rows[0];
    const notes: DayNote[] = [];
    for (let i = 1; i < rows.length; i++) {
        const note = parseDayNoteRow(headers, rows[i]);
        if (note) {
            notes.push(note);
        }
    }
    return notes;
}

/**
 * Upsert a single day note to the "Day Notes" tab (find by ID or append).
 */
export async function upsertDayNoteToSheet(spreadsheetId: string, note: DayNote): Promise<void> {
    const token = await getAccessToken();
    if (!token) {
        throw new Error("Not authenticated");
    }

    await ensureDayNoteSheetExists(spreadsheetId, token);
    let rows = await fetchDayNoteSheetRows(spreadsheetId, token, true);
    if (rows.length === 0) {
        await ensureDayNoteSheetHeaders(spreadsheetId, token);
        rows = await fetchDayNoteSheetRows(spreadsheetId, token, true);
    }

    const headers = rows[0] ?? DEFAULT_DAYNOTE_HEADERS;
    let idIndex = findHeaderIndex(headers, ["id"]);
    if (idIndex < 0) {
        await ensureDayNoteSheetHeaders(spreadsheetId, token);
        rows = await fetchDayNoteSheetRows(spreadsheetId, token, true);
        idIndex = findHeaderIndex(rows[0] ?? DEFAULT_DAYNOTE_HEADERS, ["id"]);
        if (idIndex < 0) {
            throw new Error("ID column not found in Day Notes sheet");
        }
    }

    const effectiveHeaders = rows[0] ?? DEFAULT_DAYNOTE_HEADERS;
    const rowValues = buildDayNoteRowForHeaders(effectiveHeaders, note);
    const colCount = Math.max(effectiveHeaders.length, DEFAULT_DAYNOTE_HEADERS.length);

    let rowIndex = -1;
    for (let i = 1; i < rows.length; i++) {
        if ((rows[i][idIndex] ?? "").trim() === note.id) {
            rowIndex = i + 1;
            break;
        }
    }

    if (rowIndex >= 0) {
        const endCol = toColumnLetter(colCount);
        const updateUrl = `${SHEETS_API_BASE}/${spreadsheetId}/values/${encodeURIComponent(
            `${DAY_NOTES_SHEET_TITLE}!A${rowIndex}:${endCol}${rowIndex}`
        )}?valueInputOption=RAW`;
        const updateResponse = await fetchWithTimeout(updateUrl, {
            method: "PUT",
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ values: [rowValues] }),
        });
        if (!updateResponse.ok) {
            const fallback = `Sheets API error (${updateResponse.status})`;
            throw new Error(await getSheetsErrorMessage(updateResponse, fallback));
        }
        return;
    }

    const appendUrl = `${SHEETS_API_BASE}/${spreadsheetId}/values/${encodeURIComponent(
        `${DAY_NOTES_SHEET_TITLE}!A:${toColumnLetter(colCount)}`
    )}:append?valueInputOption=RAW`;
    const appendResponse = await fetchWithTimeout(appendUrl, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ values: [rowValues] }),
    });
    if (!appendResponse.ok) {
        const fallback = `Sheets API error (${appendResponse.status})`;
        throw new Error(await getSheetsErrorMessage(appendResponse, fallback));
    }
}

/**
 * Delete day note rows from the "Day Notes" tab by IDs.
 */
export async function deleteDayNotesFromSheetByIds(
    spreadsheetId: string,
    noteIds: string[]
): Promise<number> {
    const normalizedIds = new Set(noteIds.map((id) => id.trim()).filter(Boolean));
    if (normalizedIds.size === 0) {
        return 0;
    }

    const token = await getAccessToken();
    if (!token) {
        throw new Error("Not authenticated");
    }

    const rows = await fetchDayNoteSheetRows(spreadsheetId, token, false);
    if (rows.length < 2) {
        return 0;
    }

    const headers = rows[0];
    const idIndex = findHeaderIndex(headers, ["id"]);
    if (idIndex < 0) {
        return 0;
    }

    const rowIndicesToDelete: number[] = [];
    for (let i = 1; i < rows.length; i++) {
        const noteId = (rows[i][idIndex] ?? "").trim();
        if (noteId && normalizedIds.has(noteId)) {
            rowIndicesToDelete.push(i + 1);
        }
    }

    if (rowIndicesToDelete.length === 0) {
        return 0;
    }

    await deletePatientSheetRows(spreadsheetId, token, DAY_NOTES_SHEET_TITLE, rowIndicesToDelete);
    return rowIndicesToDelete.length;
}

// =============================================================================
// Visit Types Sheet Sync
// =============================================================================

export const VISIT_TYPES_SHEET_TITLE = "Visit Types";
export const DEFAULT_VISIT_TYPE_HEADERS = [
    "code",
    "label",
    "color",
    "hidden",
    "sortOrder",
    "isBuiltIn",
    "updatedAt",
];

const VISIT_TYPES_RANGE = `${VISIT_TYPES_SHEET_TITLE}!A:${toColumnLetter(DEFAULT_VISIT_TYPE_HEADERS.length)}`;

function parseSheetBoolean(raw: string): boolean {
    const value = raw.trim().toLowerCase();
    return value === "true" || value === "1" || value === "yes";
}

/**
 * Parse one row of the Visit Types tab.
 *
 * A hand-edited sheet is untrusted input: a malformed code or colour is
 * rejected here rather than passed through to the registry, where a bad value
 * would render chips transparent instead of gray.
 */
export function parseVisitTypeRow(headers: string[], row: string[]): VisitTypeDef | null {
    const getValue = (header: string) => {
        const index = findHeaderIndex(headers, [header.toLowerCase()]);
        return index >= 0 ? (row[index] ?? "").trim() : "";
    };

    const code = getValue("code").toUpperCase();
    if (!VISIT_TYPE_CODE_REGEX.test(code)) {
        return null;
    }

    const label = getValue("label") || code;

    const colorRaw = getValue("color").toLowerCase();
    const bg = VISIT_TYPE_COLOR_REGEX.test(colorRaw) ? colorRaw : DEFAULT_VISIT_TYPE_CONFIG.bg;

    const sortOrderRaw = Number.parseInt(getValue("sortorder"), 10);
    const updatedAtRaw = getValue("updatedat");

    // `isBuiltIn` is written for human readability and deliberately ignored on
    // parse — otherwise a hand-edited sheet could make PT18 deletable.
    return {
        code,
        label: label.slice(0, MAX_VISIT_TYPE_LABEL_LENGTH),
        bg,
        hidden: parseSheetBoolean(getValue("hidden")),
        sortOrder: Number.isFinite(sortOrderRaw) ? sortOrderRaw : 0,
        createdAt: updatedAtRaw ? new Date(updatedAtRaw) : new Date(),
        updatedAt: updatedAtRaw ? new Date(updatedAtRaw) : new Date(),
    };
}

export function buildVisitTypeRowForHeaders(headers: string[], def: VisitTypeDef): string[] {
    const normalizedHeaders = headers.length > 0 ? headers : DEFAULT_VISIT_TYPE_HEADERS;
    const row = new Array(normalizedHeaders.length).fill("");

    const setCell = (aliases: string[], value: string) => {
        const index = findHeaderIndex(normalizedHeaders, aliases);
        if (index >= 0) {
            row[index] = value;
        }
    };

    setCell(["code"], def.code);
    setCell(["label"], def.label);
    setCell(["color"], def.bg);
    setCell(["hidden"], def.hidden ? "TRUE" : "FALSE");
    setCell(["sortorder"], String(def.sortOrder ?? 0));
    setCell(
        ["isbuiltin"],
        (BUILT_IN_VISIT_TYPE_CODES as readonly string[]).includes(def.code) ? "TRUE" : "FALSE"
    );
    setCell(["updatedat"], def.updatedAt.toISOString());

    return row;
}

async function fetchVisitTypeSheetRows(
    spreadsheetId: string,
    token: string,
    throwIfMissing = true
): Promise<string[][]> {
    const fetchUrl = `${SHEETS_API_BASE}/${spreadsheetId}/values/${encodeURIComponent(VISIT_TYPES_RANGE)}`;
    const response = await fetchWithTimeout(fetchUrl, {
        headers: { Authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
        if (!throwIfMissing && (response.status === 400 || response.status === 404)) {
            return [];
        }
        const fallback = `Sheets API error (${response.status})`;
        throw new Error(await getSheetsErrorMessage(response, fallback));
    }

    const raw = await response.json();
    const payload = parseWithSchema(sheetValuesSchema, raw, "Sheets values response");
    return payload.values ?? [];
}

/**
 * Fetch the visit type config from the "Visit Types" tab.
 *
 * Returns `null` — not `[]` — when the tab is absent or unreadable. An empty
 * array makes the reconciler delete every tracked row, which for a config
 * table would wipe the user's setup on every device. Existence is checked via
 * spreadsheet metadata rather than inferred from a 400.
 */
export async function fetchVisitTypesFromSheet(
    spreadsheetId: string
): Promise<VisitTypeDef[] | null> {
    const token = await getAccessToken();
    if (!token) {
        throw new Error("Not authenticated");
    }

    const sheetId = await getSheetIdByTitle(spreadsheetId, token, VISIT_TYPES_SHEET_TITLE, false);
    if (sheetId === null) {
        return null;
    }

    const rows = await fetchVisitTypeSheetRows(spreadsheetId, token, false);
    if (rows.length === 0) {
        // The tab existed a moment ago but reads empty — a rename race, not a
        // deliberate wipe. Treat it as absent rather than "delete everything".
        return null;
    }
    if (rows.length < 2) {
        return [];
    }

    const headers = rows[0];
    const defs: VisitTypeDef[] = [];
    for (let i = 1; i < rows.length; i++) {
        const def = parseVisitTypeRow(headers, rows[i]);
        if (def) {
            defs.push(def);
        }
    }
    return defs;
}

/**
 * Upsert a single visit type to the "Visit Types" tab (match on code, or append).
 * Creates the tab and its headers lazily on first write.
 */
export async function upsertVisitTypeToSheet(
    spreadsheetId: string,
    def: VisitTypeDef
): Promise<void> {
    const token = await getAccessToken();
    if (!token) {
        throw new Error("Not authenticated");
    }

    // Unconditional, mirroring upsertPatientToNamedSheet: ensureSheetHeaders
    // diffs the existing header row and appends whatever is missing. Calling it
    // only when the tab is empty would leave a partial header row (or a sheet
    // written by an older version) permanently short of columns, silently
    // dropping those fields from every row we write.
    await getSheetIdByTitle(spreadsheetId, token, VISIT_TYPES_SHEET_TITLE, true);
    await ensureSheetHeaders(
        spreadsheetId,
        token,
        VISIT_TYPES_SHEET_TITLE,
        DEFAULT_VISIT_TYPE_HEADERS
    );
    const rows = await fetchVisitTypeSheetRows(spreadsheetId, token, true);

    const codeIndex = findHeaderIndex(rows[0] ?? DEFAULT_VISIT_TYPE_HEADERS, ["code"]);
    if (codeIndex < 0) {
        throw new Error("code column not found in Visit Types sheet");
    }

    const effectiveHeaders = rows[0] ?? DEFAULT_VISIT_TYPE_HEADERS;
    const rowValues = buildVisitTypeRowForHeaders(effectiveHeaders, def);
    const colCount = Math.max(effectiveHeaders.length, DEFAULT_VISIT_TYPE_HEADERS.length);

    let rowIndex = -1;
    for (let i = 1; i < rows.length; i++) {
        if ((rows[i][codeIndex] ?? "").trim().toUpperCase() === def.code.toUpperCase()) {
            rowIndex = i + 1;
            break;
        }
    }

    if (rowIndex >= 0) {
        const endCol = toColumnLetter(colCount);
        const updateUrl = `${SHEETS_API_BASE}/${spreadsheetId}/values/${encodeURIComponent(
            `${VISIT_TYPES_SHEET_TITLE}!A${rowIndex}:${endCol}${rowIndex}`
        )}?valueInputOption=RAW`;
        const updateResponse = await fetchWithTimeout(updateUrl, {
            method: "PUT",
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ values: [rowValues] }),
        });
        if (!updateResponse.ok) {
            const fallback = `Sheets API error (${updateResponse.status})`;
            throw new Error(await getSheetsErrorMessage(updateResponse, fallback));
        }
        return;
    }

    const appendUrl = `${SHEETS_API_BASE}/${spreadsheetId}/values/${encodeURIComponent(
        `${VISIT_TYPES_SHEET_TITLE}!A:${toColumnLetter(colCount)}`
    )}:append?valueInputOption=RAW`;
    const appendResponse = await fetchWithTimeout(appendUrl, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ values: [rowValues] }),
    });
    if (!appendResponse.ok) {
        const fallback = `Sheets API error (${appendResponse.status})`;
        throw new Error(await getSheetsErrorMessage(appendResponse, fallback));
    }
}

/**
 * Delete visit type rows from the "Visit Types" tab by code.
 */
export async function deleteVisitTypesFromSheetByCodes(
    spreadsheetId: string,
    codes: string[]
): Promise<number> {
    const normalized = new Set(codes.map((code) => code.trim().toUpperCase()).filter(Boolean));
    if (normalized.size === 0) {
        return 0;
    }

    const token = await getAccessToken();
    if (!token) {
        throw new Error("Not authenticated");
    }

    const rows = await fetchVisitTypeSheetRows(spreadsheetId, token, false);
    if (rows.length < 2) {
        return 0;
    }

    const codeIndex = findHeaderIndex(rows[0], ["code"]);
    if (codeIndex < 0) {
        return 0;
    }

    const rowIndicesToDelete: number[] = [];
    for (let i = 1; i < rows.length; i++) {
        const code = (rows[i][codeIndex] ?? "").trim().toUpperCase();
        if (code && normalized.has(code)) {
            rowIndicesToDelete.push(i + 1);
        }
    }

    if (rowIndicesToDelete.length === 0) {
        return 0;
    }

    await deletePatientSheetRows(spreadsheetId, token, VISIT_TYPES_SHEET_TITLE, rowIndicesToDelete);
    return rowIndicesToDelete.length;
}

// =============================================================================
// Quick Notes Sheet Sync
// =============================================================================
// One fixed row: A1:C1 = header, A2:C2 = the shared sidebar note. Written with
// valueInputOption=RAW so codes like "0123" keep their leading zero and text
// starting with "=" is never evaluated as a formula.

export const QUICK_NOTES_SHEET_TITLE = "Quick Notes";
const QUICK_NOTES_HEADERS = ["id", "text", "updatedAt"];
const QUICK_NOTES_RANGE = `${QUICK_NOTES_SHEET_TITLE}!A1:C2`;

/**
 * Fetch the shared quick note from the "Quick Notes" tab.
 * Returns `null` when the tab or its data row is missing or unparseable, so the
 * caller leaves the local note alone. One API call per pull.
 */
export async function fetchQuickNoteFromSheet(spreadsheetId: string): Promise<QuickNote | null> {
    const token = await getAccessToken();
    if (!token) {
        throw new Error("Not authenticated");
    }

    const url = `${SHEETS_API_BASE}/${spreadsheetId}/values/${encodeURIComponent(QUICK_NOTES_RANGE)}`;
    const response = await fetchWithTimeout(url, {
        headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
        // 400 = range refers to a tab that doesn't exist yet
        if (response.status === 400 || response.status === 404) {
            return null;
        }
        const fallback = `Sheets API error (${response.status})`;
        throw new Error(await getSheetsErrorMessage(response, fallback));
    }

    const raw = await response.json();
    const payload = parseWithSchema(sheetValuesSchema, raw, "Sheets values response");
    const row = payload.values?.[1];
    if (!row) {
        return null;
    }
    const updatedAt = new Date(row[2] ?? "");
    if (Number.isNaN(updatedAt.getTime())) {
        return null;
    }
    return { id: QUICK_NOTE_ID, text: row[1] ?? "", updatedAt };
}

async function putQuickNoteRange(
    spreadsheetId: string,
    token: string,
    note: QuickNote
): Promise<Response> {
    const url = `${SHEETS_API_BASE}/${spreadsheetId}/values/${encodeURIComponent(QUICK_NOTES_RANGE)}?valueInputOption=RAW`;
    return fetchWithTimeout(url, {
        method: "PUT",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            range: QUICK_NOTES_RANGE,
            majorDimension: "ROWS",
            values: [QUICK_NOTES_HEADERS, [QUICK_NOTE_ID, note.text, note.updatedAt.toISOString()]],
        }),
    });
}

/**
 * Write the shared quick note (header + data row) to the "Quick Notes" tab.
 * Creates the tab on first write.
 */
export async function upsertQuickNoteToSheet(spreadsheetId: string, note: QuickNote): Promise<void> {
    const token = await getAccessToken();
    if (!token) {
        throw new Error("Not authenticated");
    }

    let response = await putQuickNoteRange(spreadsheetId, token, note);
    if (response.status === 400) {
        // Most likely the tab doesn't exist yet — create it and retry once.
        await getSheetIdByTitle(spreadsheetId, token, QUICK_NOTES_SHEET_TITLE, true);
        response = await putQuickNoteRange(spreadsheetId, token, note);
    }
    if (!response.ok) {
        const fallback = `Sheets API error (${response.status})`;
        throw new Error(await getSheetsErrorMessage(response, fallback));
    }
}
