import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup } from "@testing-library/react";
import { BrowserRouter } from "react-router-dom";

// Stable hoisted state objects so action identities don't churn across
// re-renders — effects here depend on store actions and would otherwise loop.
const { patientStoreState, appointmentStoreState, scheduleStoreState } = vi.hoisted(() => ({
    patientStoreState: {
        patients: [] as Array<Record<string, unknown>>,
        loadAll: vi.fn().mockResolvedValue(undefined),
        add: vi.fn(),
        reactivate: vi.fn().mockResolvedValue(undefined),
    },
    appointmentStoreState: {
        appointments: [],
        create: vi.fn(),
        update: vi.fn().mockResolvedValue(undefined),
    },
    scheduleStoreState: {
        setSelectedDate: vi.fn(),
    },
}));

vi.mock("../stores", () => ({
    usePatientStore: () => patientStoreState,
    useAppointmentStore: Object.assign(() => appointmentStoreState, {
        getState: () => appointmentStoreState,
    }),
    useScheduleStore: Object.assign(() => scheduleStoreState, {
        getState: () => scheduleStoreState,
    }),
}));

vi.mock("../stores/undoStore", () => ({
    runWithoutUndo: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

// Three visits for the same new patient in one scanned week — the exact shape
// that used to mint three separate profiles. Hoisted so the vi.mock factory,
// which is lifted above these declarations, can reach it.
const { samePatientThreeVisits } = vi.hoisted(() => ({
    samePatientThreeVisits: {
        appointments: [
            { rawName: "Robert Vance", date: "2026-08-18", time: "09:00", duration: 60, visitType: null, notes: "" },
            { rawName: "Robert Vance", date: "2026-08-20", time: "10:00", duration: 60, visitType: null, notes: "" },
            { rawName: "Robert Vance", date: "2026-08-22", time: "11:00", duration: 60, visitType: null, notes: "" },
        ],
    },
}));

vi.mock("../api/ocr", () => ({
    processScreenshotFile: vi.fn().mockResolvedValue(samePatientThreeVisits),
}));

vi.mock("../api/geocode", () => ({
    geocodeAddress: vi.fn().mockRejectedValue(new Error("no geocoding in tests")),
}));

import { ScanPage } from "./ScanPage";
import { db } from "../db/schema";
import type { Appointment } from "../types";

// Without globals, RTL doesn't auto-unmount between tests.
afterEach(() => cleanup());

describe("ScanPage import — one profile per person", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        patientStoreState.patients = [];
        let createdPatients = 0;
        patientStoreState.add.mockImplementation(async () => `new-patient-${++createdPatients}`);
        let createdAppointments = 0;
        appointmentStoreState.create.mockImplementation(async () => `new-appt-${++createdAppointments}`);
    });

    it("creates one patient for a name scanned across several visits", async () => {
        render(
            <BrowserRouter>
                <ScanPage />
            </BrowserRouter>
        );

        const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
        const file = new File(["screenshot"], "week.png", { type: "image/png" });
        fireEvent.change(fileInput, { target: { files: [file] } });

        // Every row is unmatched (no existing patients), so each needs the
        // explicit "Import as New Patient" confirmation.
        const newPatientButtons = await waitFor(() => {
            const buttons = screen.getAllByRole("button", { name: /Import as New Patient/i });
            expect(buttons).toHaveLength(3);
            return buttons;
        });
        newPatientButtons.forEach((button) => fireEvent.click(button));

        const importButton = await screen.findByRole("button", { name: /Import 3 Appointments/i });
        fireEvent.click(importButton);

        await waitFor(() => {
            expect(appointmentStoreState.create).toHaveBeenCalledTimes(3);
        });

        expect(patientStoreState.add).toHaveBeenCalledTimes(1);
        expect(patientStoreState.add).toHaveBeenCalledWith(
            expect.objectContaining({ fullName: "Robert Vance" })
        );

        const patientIds = appointmentStoreState.create.mock.calls.map(([appt]) => appt.patientId);
        expect(new Set(patientIds).size).toBe(1);
    });
});

describe("ScanPage import — existing patient", () => {
    beforeEach(async () => {
        vi.clearAllMocks();
        await db.appointments.clear();
        patientStoreState.patients = [
            {
                id: "p-robert",
                fullName: "Robert Vance",
                nicknames: [],
                phoneNumbers: [],
                alternateContacts: [],
                address: "",
                status: "active",
                notes: "",
                createdAt: new Date(),
                updatedAt: new Date(),
            },
        ];
        let createdAppointments = 0;
        appointmentStoreState.create.mockImplementation(async () => `new-appt-${++createdAppointments}`);
        // Already imported on a previous scan.
        await db.appointments.add({
            id: "existing-1",
            patientId: "p-robert",
            date: "2026-08-18",
            startTime: "09:00",
            duration: 60,
            status: "scheduled",
            syncStatus: "synced",
            createdAt: new Date(),
            updatedAt: new Date(),
        } as Appointment);
    });

    it("skips visits already on the schedule, lets an auto match be skipped, and keeps scanned times", async () => {
        render(
            <BrowserRouter>
                <ScanPage />
            </BrowserRouter>
        );

        const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
        fireEvent.change(fileInput, { target: { files: [new File(["x"], "week.png", { type: "image/png" })] } });


        // Three auto matches, one already scheduled -> 2 to import.
        await screen.findByRole("button", { name: /Import 2 Appointments/i });
        expect(screen.getByText(/Already on the schedule this day at 09:00/i)).toBeInTheDocument();
        expect(screen.getAllByRole("button", { name: /Change match/i })).toHaveLength(3);

        // Skip the 08-22 visit (third card).
        fireEvent.click(screen.getAllByRole("button", { name: /Skip this visit/i })[2]);
        const importButton = await screen.findByRole("button", { name: /Import 1 Appointment$/i });
        fireEvent.click(importButton);

        await waitFor(() => {
            expect(appointmentStoreState.create).toHaveBeenCalledTimes(1);
        });
        expect(appointmentStoreState.create).toHaveBeenCalledWith(
            expect.objectContaining({ patientId: "p-robert", date: "2026-08-20", startTime: "10:00" })
        );
        // Route re-ordering is opt-in, so the scanned time is not rewritten.
        expect(appointmentStoreState.update).not.toHaveBeenCalled();
        expect(await screen.findByText(/Skipped 1 visit already on the schedule/i)).toBeInTheDocument();
    });
});
