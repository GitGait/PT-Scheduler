import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, act, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { BrowserRouter, MemoryRouter, Route, Routes } from "react-router-dom";
// Read as text (not imported as a module) so the guard below can assert on the
// source without pulling SchedulePage's heavy dependency graph into this suite.
import schedulePageSource from "./SchedulePage.tsx?raw";

// Mock all stores completely. Hoist stable state objects so function identities
// don't churn across re-renders — otherwise effects that depend on store actions
// loop forever and exhaust the heap.
const { patientStoreState, syncStoreState, appointmentStoreState, themeStoreState } = vi.hoisted(() => ({
    patientStoreState: {
        patients: [] as unknown[],
        loadAll: vi.fn().mockResolvedValue(undefined),
        loading: false,
        search: vi.fn(),
        getById: vi.fn(),
        add: vi.fn().mockResolvedValue(undefined),
        discharge: vi.fn().mockResolvedValue(undefined),
        reactivate: vi.fn().mockResolvedValue(undefined),
        markForOtherPt: vi.fn().mockResolvedValue(undefined),
        update: vi.fn().mockResolvedValue(undefined),
        delete: vi.fn().mockResolvedValue(undefined),
        clearError: vi.fn(),
        searchQuery: "",
        error: null as string | null,
    },
    syncStoreState: {
        isOnline: true,
        pendingCount: 0,
        spreadsheetId: "",
        refreshPendingCount: vi.fn().mockResolvedValue(undefined),
    },
    appointmentStoreState: {
        appointments: [],
        loadByRange: vi.fn().mockResolvedValue(undefined),
        markComplete: vi.fn().mockResolvedValue(undefined),
        loading: false,
    },
    themeStoreState: {
        mode: "system" as const,
        setMode: vi.fn(),
    },
}));

vi.mock("../stores", () => ({
    usePatientStore: Object.assign(() => patientStoreState, { getState: () => patientStoreState }),
    useSyncStore: () => syncStoreState,
    useAppointmentStore: () => appointmentStoreState,
    useThemeStore: () => themeStoreState,
}));

// Mock OCR API
vi.mock("../api/ocr", () => ({
    processScreenshotFile: vi.fn().mockResolvedValue({ appointments: [] }),
}));

// Import pages after mocking
import { ScanPage } from "./ScanPage";
import { PatientsPage } from "./PatientsPage";
import { PatientDetailPage } from "./PatientDetailPage";
import { SettingsPage } from "./SettingsPage";
import { patientDB } from "../db/operations";
import { UndoSurface } from "../components/ui/UndoDeleteToast";
import { useUndoStore, recordUndo } from "../stores/undoStore";

describe("Page Smoke Tests", () => {
    const renderWithRouter = (component: React.ReactElement) => {
        return render(<BrowserRouter>{component}</BrowserRouter>);
    };

    it("ScanPage renders without crashing", () => {
        renderWithRouter(<ScanPage />);
        expect(screen.getByText(/Scan Schedule/i)).toBeDefined();
    });

    it("SettingsPage renders without crashing", () => {
        renderWithRouter(<SettingsPage />);
        expect(screen.getByRole("heading", { name: /^Settings$/i })).toBeDefined();
    });
});

describe("undo surface re-render isolation", () => {
    // SchedulePage subscribes to the appointment store with no selector, so any
    // undo-store subscription placed there would re-render the whole ~2500-line
    // page on every push and every toast timer tick. These two tests are the
    // only automated defense against someone "simplifying" UndoSurface back
    // into a props-driven component.

    it("SchedulePage never subscribes to the undo stack itself", () => {
        expect(schedulePageSource).not.toMatch(/useUndoStack/);
        expect(schedulePageSource).not.toMatch(/useUndoStore/);
        // It may only reach undo through non-subscribing module functions.
        expect(schedulePageSource).toMatch(/<UndoSurface \/>/);
    });

    it("pushing an undo entry does not re-render siblings of UndoSurface", () => {
        let siblingRenders = 0;
        function Sibling() {
            siblingRenders += 1;
            return <div>sibling</div>;
        }

        render(
            <>
                <Sibling />
                <UndoSurface />
            </>
        );

        const before = siblingRenders;

        act(() => {
            recordUndo({
                kind: "update",
                reason: "move",
                appointmentId: "a",
                before: { startTime: "09:00" },
                after: { startTime: "10:00" },
            });
        });

        // The toast itself appeared…
        expect(screen.getByText("Appointment moved")).toBeDefined();
        // …but the push cost the rest of the tree nothing.
        expect(siblingRenders).toBe(before);

        useUndoStore.getState().clearHistory();
    });
});

describe("PatientsPage quick card actions", () => {
    const makePatient = (status: string) => ({
        id: "p1",
        fullName: "Jane Doe",
        nicknames: [],
        phoneNumbers: [],
        address: "",
        status,
        createdAt: new Date(),
        updatedAt: new Date(),
    });

    const renderPage = () => render(<BrowserRouter><PatientsPage /></BrowserRouter>);

    afterEach(() => {
        cleanup();
        patientStoreState.patients = [];
        vi.restoreAllMocks();
        patientStoreState.discharge.mockClear();
        patientStoreState.reactivate.mockClear();
        patientStoreState.delete.mockClear();
        patientStoreState.update.mockClear();
    });

    it("Discharge button discharges without opening the patient", async () => {
        patientStoreState.patients = [makePatient("active")];
        renderPage();
        const startPath = window.location.pathname;
        fireEvent.click(screen.getByRole("button", { name: "Discharge Jane Doe" }));
        await waitFor(() => expect(patientStoreState.discharge).toHaveBeenCalledWith("p1"));
        expect(window.location.pathname).toBe(startPath);
        expect(await screen.findByText("Discharged Jane Doe.")).toBeDefined();
        fireEvent.click(screen.getByRole("button", { name: "Undo" }));
        await waitFor(() =>
            expect(patientStoreState.update).toHaveBeenCalledWith(
                "p1",
                { status: "active", forOtherPtAt: undefined },
                { record: false }
            )
        );
    });

    it("Delete button deletes only after confirm", async () => {
        patientStoreState.patients = [makePatient("active")];
        const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
        renderPage();
        fireEvent.click(screen.getByRole("button", { name: "Delete Jane Doe" }));
        expect(confirmSpy).toHaveBeenCalled();
        expect(patientStoreState.delete).not.toHaveBeenCalled();

        confirmSpy.mockReturnValue(true);
        fireEvent.click(screen.getByRole("button", { name: "Delete Jane Doe" }));
        await waitFor(() => expect(patientStoreState.delete).toHaveBeenCalledWith("p1", { deleteVisits: false }));
    });

    it("Discharged tab shows Reactivate instead of Discharge", async () => {
        patientStoreState.patients = [makePatient("discharged")];
        renderPage();
        fireEvent.click(screen.getByRole("button", { name: /^Discharged/ }));
        fireEvent.click(await screen.findByRole("button", { name: "Reactivate Jane Doe" }));
        await waitFor(() => expect(patientStoreState.reactivate).toHaveBeenCalledWith("p1"));
        expect(screen.queryByRole("button", { name: "Discharge Jane Doe" })).toBeNull();
    });
});

describe("PatientDetailPage", () => {
    const patient = {
        id: "p1",
        fullName: "Jane Doe",
        nicknames: [],
        phoneNumbers: [],
        alternateContacts: [],
        address: "",
        status: "evaluation",
        notes: "Gate 12\nEmail: old@b.com",
        createdAt: new Date(),
        updatedAt: new Date(),
    };

    beforeEach(() => {
        patientStoreState.patients = [patient];
        render(
            <MemoryRouter initialEntries={["/patients/p1"]}>
                <Routes>
                    <Route path="/patients/:id" element={<PatientDetailPage />} />
                </Routes>
            </MemoryRouter>
        );
    });

    afterEach(() => {
        cleanup();
        patientStoreState.patients = [];
        patientStoreState.error = null;
        patientStoreState.discharge.mockClear();
        patientStoreState.update.mockClear();
    });

    it("offers Undo after a discharge, back to the earlier status", async () => {
        fireEvent.click(screen.getByRole("button", { name: "Discharge" }));
        fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
        await waitFor(() =>
            expect(patientStoreState.update).toHaveBeenCalledWith(
                "p1",
                { status: "evaluation", forOtherPtAt: undefined },
                { record: false }
            )
        );
    });

    it("says so when a discharge fails", async () => {
        patientStoreState.error = "Disk full";
        fireEvent.click(screen.getByRole("button", { name: "Discharge" }));
        expect(await screen.findByText(/Disk full/)).toBeDefined();
        expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    });

    it("edits the email and its copy in the notes together", async () => {
        fireEvent.click(screen.getByRole("button", { name: "Edit patient" }));
        const email = screen.getByLabelText("Email");
        expect(email).toHaveProperty("value", "old@b.com");
        fireEvent.change(email, { target: { value: "new@b.com" } });
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        await waitFor(() =>
            expect(patientStoreState.update).toHaveBeenCalledWith(
                "p1",
                expect.objectContaining({ email: "new@b.com", notes: "Gate 12\nEmail: new@b.com" })
            )
        );
    });
});

describe("Add Patient duplicate check", () => {
    it("warns about a similar patient before adding", async () => {
        await patientDB.add({
            fullName: "Robert Smith",
            nicknames: [],
            phoneNumbers: [],
            alternateContacts: [],
            address: "1 Elm St",
            status: "discharged",
            notes: "",
        });
        render(<BrowserRouter><PatientsPage /></BrowserRouter>);
        fireEvent.click(screen.getByRole("button", { name: "Add patient" }));
        fireEvent.change(screen.getByPlaceholderText("Jane Doe"), { target: { value: "Bob Smith" } });
        // The empty list behind the form has an Add Patient button too.
        fireEvent.click(screen.getAllByRole("button", { name: "Add Patient" }).at(-1)!);

        expect(await screen.findByRole("link", { name: "Robert Smith" })).toBeDefined();
        expect(patientStoreState.add).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole("button", { name: "Add Anyway" }));
        await waitFor(() => expect(patientStoreState.add).toHaveBeenCalled());
        cleanup();
    });
});
