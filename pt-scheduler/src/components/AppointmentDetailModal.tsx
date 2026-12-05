import { useState, useEffect, useRef, useCallback } from "react";
import { X, Phone, MapPin, Clock, ClipboardList, FileText, Save, Loader2, Tag, User, Users, Plus, Trash2 } from "lucide-react";
import { Button } from "./ui/Button";
import type { Appointment, Patient, VisitType } from "../types";
import type { AlternateContact } from "../utils/validation";
import { VisitTypeSelect } from "./ui/VisitTypeSelect";
import { AlternateContactsEditor, cleanAlternateContacts } from "./ui/AlternateContactsEditor";
import { appointmentDB } from "../db/operations";
import {
    isPersonalEvent,
    PERSONAL_CATEGORIES,
    getPersonalCategoryLabel,
} from "../utils/personalEventColors";
import { ChipNoteEditor } from "./appointments/ChipNoteEditor";
import { useChipNoteEditor } from "./appointments/useChipNoteEditor";
import { firstMeaningfulNoteLine, meaningfulNoteLines } from "../utils/chipNoteText";
import { beginUndoBatch, endUndoBatch, abortUndoBatch } from "../stores/undoStore";
import { AppointmentTimingFields } from "./appointments/AppointmentTimingFields";
import { isValidQuarterHour } from "../utils/scheduling";
import { useUnsavedChangesGuard } from "../hooks/useUnsavedChangesGuard";

interface AppointmentDetailModalProps {
    appointment: Appointment;
    patient: Patient | undefined;
    isOpen: boolean;
    onClose: () => void;
    onSavePatient: (patientId: string, changes: Partial<Patient>) => Promise<void>;
    onSaveAppointment: (appointmentId: string, changes: Partial<Appointment>) => Promise<void>;
    onChipNote: (notes: string[], color?: string) => void;
    onPatientChipNote: (notes: string[], color?: string) => void;
    onDeleteAppointment?: (appointmentId: string, options?: { immediate?: boolean }) => Promise<void>;
    onSyncToSheet?: (patient: Patient) => Promise<void>;
}

export function AppointmentDetailModal({
    appointment,
    patient,
    isOpen,
    onClose,
    onSavePatient,
    onSaveAppointment,
    onChipNote,
    onPatientChipNote,
    onDeleteAppointment,
    onSyncToSheet,
}: AppointmentDetailModalProps) {
    const [fullName, setFullName] = useState("");
    const [phoneNumbers, setPhoneNumbers] = useState<{ number: string; label: string }[]>([{ number: "", label: "" }]);
    const [address, setAddress] = useState("");
    const [nicknames, setNicknames] = useState("");
    const [facilityName, setFacilityName] = useState("");
    const [patientNotes, setPatientNotes] = useState("");
    const [visitType, setVisitType] = useState<VisitType>(null);
    const [altContacts, setAltContacts] = useState<AlternateContact[]>([]);
    const [personalTitle, setPersonalTitle] = useState("");
    const [personalAddress, setPersonalAddress] = useState("");
    const [personalCategory, setPersonalCategory] = useState("other");
    const [isSaving, setIsSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [successMessage, setSuccessMessage] = useState<string | null>(null);
    const [siblingCount, setSiblingCount] = useState(0);
    const [applyAddressToAll, setApplyAddressToAll] = useState(false);
    const [confirmingDelete, setConfirmingDelete] = useState<"this" | "all" | null>(null);
    const [visitDate, setVisitDate] = useState("");
    const [startTime, setStartTime] = useState("");
    const [duration, setDuration] = useState(60);

    const isPersonal = isPersonalEvent(appointment);
    const initializedRef = useRef(false);
    const [baselineToken, setBaselineToken] = useState(0);
    const [baselineSnapshot, setBaselineSnapshot] = useState<string | null>(null);

    // The chip banners the note's lines that aren't import boilerplate, as many
    // as the chip's height allows, so echo those back while the user types.
    const chipPreviewLines = meaningfulNoteLines(patientNotes);

    // The old "Appointment Notes" box wrote Appointment.notes, which mirrors the
    // Google Calendar description and is never rendered. Seed the chip-note
    // input from it so text typed there before isn't stranded.
    const chipNoteEditor = useChipNoteEditor(appointment, patient, {
        onChipNote,
        onPatientChipNote,
        seedNewNoteText: firstMeaningfulNoteLine(appointment.notes),
    });

    // Initialize form values once when modal opens — gated by ref so
    // background sync refreshing patient/appointment props won't overwrite edits
    useEffect(() => {
        if (!isOpen) {
            initializedRef.current = false;
            return;
        }
        if (initializedRef.current) {
            return;
        }
        initializedRef.current = true;

        if (patient) {
            setFullName(patient.fullName || "");
            setPhoneNumbers(
                patient.phoneNumbers.length > 0
                    ? patient.phoneNumbers.map((pn) => ({ number: pn.number, label: pn.label ?? "" }))
                    : [{ number: "", label: "" }]
            );
            setAddress(patient.address || "");
            setNicknames(patient.nicknames?.join(", ") || "");
            setFacilityName(patient.facilityName || "");
            setPatientNotes(patient.notes || "");
            setAltContacts(patient.alternateContacts?.length ? [...patient.alternateContacts] : []);
        }
        setVisitType(appointment.visitType ?? null);
        setVisitDate(appointment.date);
        setStartTime(appointment.startTime);
        setDuration(appointment.duration);
        setPersonalTitle(appointment.title || "");
        setPersonalAddress(appointment.address || "");
        setPersonalCategory(appointment.personalCategory || "other");
        setError(null);
        setSuccessMessage(null);
        // Capture the "unchanged" snapshot on the render these values land in.
        setBaselineToken((token) => token + 1);
        setSiblingCount(0);
        setApplyAddressToAll(false);
        setConfirmingDelete(null);

        if (isPersonalEvent(appointment)) {
            const appointmentId = appointment.id;
            appointmentDB.findRecurringSiblings(appointment).then((siblings) => {
                // Guard against stale results if modal was reopened with a different appointment
                if (appointmentId !== appointment.id) return;
                setSiblingCount(siblings.length);
                setApplyAddressToAll(siblings.length > 0);
            }).catch(() => {
                // Silently ignore — siblings just won't be available
            });
        }
    }, [patient, appointment, isOpen]);

    // Everything the form can change before Save. The chip-note list is local
    // until Save too, so it counts.
    const formSnapshot = JSON.stringify({
        fullName,
        phoneNumbers,
        address,
        nicknames,
        facilityName,
        patientNotes,
        visitType,
        altContacts,
        personalTitle,
        personalAddress,
        personalCategory,
        visitDate,
        startTime,
        duration,
        chipNotes: chipNoteEditor.notes,
        newChipNote: chipNoteEditor.newNoteText,
        chipColor: chipNoteEditor.selectedColor,
        chipApplyToAll: chipNoteEditor.applyToAll,
    });

    useEffect(() => {
        if (baselineToken > 0) setBaselineSnapshot(formSnapshot);
        // Only when a new open's values land, not on every keystroke.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [baselineToken]);

    const isDirty = isOpen && baselineSnapshot !== null && formSnapshot !== baselineSnapshot;
    // Backdrop, X, Escape and phone Back ask before dropping edits; the
    // footer Cancel is deliberate and closes straight away.
    const { requestClose } = useUnsavedChangesGuard({ open: isOpen, isDirty, onDiscard: onClose });

    // Close on Escape key
    useEffect(() => {
        if (!isOpen) return;
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                requestClose();
            }
        };
        document.addEventListener("keydown", handleKeyDown);
        return () => document.removeEventListener("keydown", handleKeyDown);
    }, [isOpen, requestClose]);

    // Track auto-close timer so it can be cleaned up
    const autoCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    useEffect(() => {
        return () => {
            if (autoCloseTimerRef.current) {
                clearTimeout(autoCloseTimerRef.current);
            }
        };
    }, []);

    const scheduleAutoClose = useCallback(() => {
        if (autoCloseTimerRef.current) {
            clearTimeout(autoCloseTimerRef.current);
        }
        autoCloseTimerRef.current = setTimeout(() => {
            onClose();
        }, 1000);
    }, [onClose]);

    if (!isOpen) {
        return null;
    }

    const handleSave = async () => {
        if (!isPersonal && !patient) {
            setError("Patient not found");
            return;
        }

        // Checked before anything is written — chip notes save below and an
        // empty name would also make the sheet row unparseable on pull-back.
        if (!isPersonal && !fullName.trim()) {
            setError("Patient name is required.");
            return;
        }

        if (!visitDate) {
            setError("Please choose a date.");
            return;
        }
        // Imported visits can sit off the quarter hour; only check a new time.
        if (startTime !== appointment.startTime && !isValidQuarterHour(startTime)) {
            setError("Start time must be on the quarter hour (:00, :15, :30, :45).");
            return;
        }
        const timingChanged =
            visitDate !== appointment.date ||
            startTime !== appointment.startTime ||
            duration !== appointment.duration;
        // Only this occurrence moves, even for a recurring personal event.
        const timingChanges: Partial<Appointment> = timingChanged
            ? { date: visitDate, startTime, duration }
            : {};

        setIsSaving(true);
        setError(null);
        setSuccessMessage(null);
        setConfirmingDelete(null);

        try {
            // Chip notes persist through their own handlers, independent of the
            // patient/appointment change checks below.
            chipNoteEditor.save();

            if (isPersonal) {
                const titleChanged = personalTitle !== (appointment.title || "");
                const addressChanged = personalAddress.trim() !== (appointment.address || "");
                const categoryChanged = personalCategory !== (appointment.personalCategory || "other");

                if (titleChanged || addressChanged || categoryChanged || timingChanged) {
                    // Fan out across recurring siblings as ONE undo entry, so
                    // reverting a recurring edit doesn't take N taps. Siblings
                    // are fetched first because the batch label carries a count.
                    const siblings =
                        addressChanged && applyAddressToAll
                            ? await appointmentDB.findRecurringSiblings(appointment)
                            : [];
                    const batched = siblings.length > 0;
                    if (batched) {
                        beginUndoBatch(
                            "recurring-edit",
                            `Edited ${siblings.length + 1} recurring events`
                        );
                    }

                    try {
                        await onSaveAppointment(appointment.id, {
                            title: personalTitle.trim(),
                            address: personalAddress.trim() || undefined,
                            personalCategory,
                            ...timingChanges,
                        });

                        for (const sibling of siblings) {
                            await onSaveAppointment(sibling.id, {
                                address: personalAddress.trim() || undefined,
                            });
                        }
                        if (batched) endUndoBatch();
                    } catch (err) {
                        if (batched) abortUndoBatch();
                        setError(err instanceof Error ? err.message : "Failed to update some occurrences");
                        return; // Keep modal open so user sees the error
                    }

                    setSuccessMessage("Changes saved successfully!");
                    scheduleAutoClose();
                } else {
                    onClose();
                }
            } else {
                // Filter out empty alternate contacts
                const cleanedContacts = cleanAlternateContacts(altContacts);

                // Check if patient data changed
                const cleanedPhones = phoneNumbers
                    .filter((pn) => pn.number.trim())
                    .map((pn) => {
                        const label = pn.label.trim();
                        return label ? { number: pn.number.trim(), label } : { number: pn.number.trim() };
                    });
                const phonesChanged = JSON.stringify(cleanedPhones) !== JSON.stringify(patient!.phoneNumbers ?? []);
                const altContactsChanged = JSON.stringify(cleanedContacts) !== JSON.stringify(patient!.alternateContacts ?? []);
                const nicknamesArray = nicknames.split(",").map(n => n.trim()).filter(Boolean);
                const nicknamesChanged = JSON.stringify(nicknamesArray) !== JSON.stringify(patient!.nicknames ?? []);
                const facilityChanged = facilityName.trim() !== (patient!.facilityName || "");
                const fullNameChanged = fullName.trim() !== patient!.fullName;
                const notesChanged = patientNotes.trim() !== (patient!.notes || "");
                const patientChanged = phonesChanged || address !== patient!.address || altContactsChanged || nicknamesChanged || facilityChanged || fullNameChanged || notesChanged;
                const visitTypeChanged = visitType !== (appointment.visitType ?? null);
                const appointmentChanged = visitTypeChanged || timingChanged;

                if (patientChanged) {
                    await onSavePatient(patient!.id, {
                        fullName: fullName.trim(),
                        phoneNumbers: cleanedPhones,
                        address,
                        alternateContacts: cleanedContacts,
                        nicknames: nicknamesArray,
                        facilityName: facilityName.trim() || undefined,
                        notes: patientNotes.trim(),
                    });

                    if (onSyncToSheet) {
                        // Every edited field must be carried here too, or this
                        // immediate sheet write pushes the old value back over
                        // the queued one.
                        const updatedPatient: Patient = {
                            ...patient!,
                            fullName: fullName.trim(),
                            phoneNumbers: cleanedPhones,
                            address,
                            alternateContacts: cleanedContacts,
                            nicknames: nicknamesArray,
                            facilityName: facilityName.trim() || undefined,
                            notes: patientNotes.trim(),
                        };
                        await onSyncToSheet(updatedPatient);
                    }
                }

                if (appointmentChanged) {
                    await onSaveAppointment(appointment.id, {
                        visitType: visitType,
                        ...timingChanges,
                    });
                }

                if (patientChanged || appointmentChanged) {
                    setSuccessMessage("Changes saved successfully!");
                    scheduleAutoClose();
                } else {
                    onClose();
                }
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : "Failed to save changes");
        } finally {
            setIsSaving(false);
        }
    };

    const formatTime = (time: string) => {
        const [hours, minutes] = time.split(":");
        const hour = parseInt(hours, 10);
        const ampm = hour >= 12 ? "PM" : "AM";
        const hour12 = ((hour + 11) % 12) + 1;
        return `${hour12}:${minutes} ${ampm}`;
    };

    const formatDate = (dateStr: string) => {
        const date = new Date(`${dateStr}T12:00:00`);
        return date.toLocaleDateString("en-US", {
            weekday: "long",
            month: "long",
            day: "numeric",
            year: "numeric",
        });
    };

    return (
        <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/30"
            onClick={requestClose}
        >
            <div
                role="dialog"
                aria-modal="true"
                className="bg-[var(--color-surface)] rounded-lg shadow-2xl w-full max-w-lg mx-4 max-h-[90vh] overflow-y-auto animate-slide-in"
                onClick={(event) => event.stopPropagation()}
            >
                {/* Header */}
                <div className="flex items-center justify-between px-6 py-4 border-b border-[var(--color-border)] sticky top-0 bg-[var(--color-surface)]">
                    <h2 className="text-lg font-medium text-[var(--color-text-primary)]">
                        {isPersonal ? "Event Details" : "Appointment Details"}
                    </h2>
                    <button
                        onClick={requestClose}
                        className="w-9 h-9 flex items-center justify-center rounded-full hover:bg-[var(--color-surface-hover)]"
                        aria-label="Close"
                    >
                        <X className="w-5 h-5 text-[var(--color-text-secondary)]" />
                    </button>
                </div>

                {/* Content */}
                <div className="p-6 space-y-6">
                    {/* Header: Name + Time */}
                    <div>
                        <h3 className="text-xl font-medium text-[var(--color-text-primary)]">
                            {isPersonal
                                ? (appointment.title || getPersonalCategoryLabel(appointment.personalCategory))
                                : (fullName || patient?.fullName || "Unknown Patient")}
                        </h3>
                        <p className="text-sm text-[var(--color-text-secondary)] mt-1">
                            <Clock className="w-4 h-4 inline mr-1" />
                            {formatDate(appointment.date)} at {formatTime(appointment.startTime)}
                            {" "}({appointment.duration} min)
                        </p>
                    </div>

                    <AppointmentTimingFields
                        date={visitDate}
                        startTime={startTime}
                        duration={duration}
                        onDateChange={setVisitDate}
                        onStartTimeChange={setStartTime}
                        onDurationChange={setDuration}
                    />

                    {isPersonal ? (
                        <>
                            {/* Title */}
                            <div>
                                <label className="flex items-center gap-2 text-sm font-medium text-[var(--color-text-secondary)] mb-2">
                                    <FileText className="w-4 h-4" />
                                    Title
                                </label>
                                <input
                                    type="text"
                                    value={personalTitle}
                                    onChange={(e) => setPersonalTitle(e.target.value)}
                                    placeholder="e.g., Lunch with Sarah"
                                    className="w-full input-google"
                                />
                            </div>

                            {/* Category */}
                            <div>
                                <label className="flex items-center gap-2 text-sm font-medium text-[var(--color-text-secondary)] mb-2">
                                    <Tag className="w-4 h-4" />
                                    Category
                                </label>
                                <select
                                    value={personalCategory}
                                    onChange={(e) => setPersonalCategory(e.target.value)}
                                    className="w-full input-google"
                                >
                                    {PERSONAL_CATEGORIES.map((cat) => (
                                        <option key={cat} value={cat}>
                                            {getPersonalCategoryLabel(cat)}
                                        </option>
                                    ))}
                                </select>
                            </div>

                            {/* Address */}
                            <div>
                                <label className="flex items-center gap-2 text-sm font-medium text-[var(--color-text-secondary)] mb-2">
                                    <MapPin className="w-4 h-4" />
                                    Address
                                </label>
                                <input
                                    type="text"
                                    value={personalAddress}
                                    onChange={(e) => setPersonalAddress(e.target.value)}
                                    placeholder="e.g., 123 Main St, City, ST"
                                    className="w-full input-google"
                                />
                                {siblingCount > 0 && (
                                    <label className="flex items-center gap-2 mt-1.5 text-sm text-[var(--color-text-secondary)] cursor-pointer select-none">
                                        <input
                                            type="checkbox"
                                            checked={applyAddressToAll}
                                            onChange={(e) => setApplyAddressToAll(e.target.checked)}
                                            className="rounded"
                                        />
                                        Apply to all {siblingCount + 1} occurrences
                                    </label>
                                )}
                            </div>
                        </>
                    ) : (
                        <>
                            {/* Full Name */}
                            <div>
                                <label className="flex items-center gap-2 text-sm font-medium text-[var(--color-text-secondary)] mb-2">
                                    <User className="w-4 h-4" />
                                    Full Name
                                </label>
                                <input
                                    type="text"
                                    value={fullName}
                                    onChange={(e) => setFullName(e.target.value)}
                                    placeholder="e.g., Smith, Robert"
                                    className="w-full input-google"
                                />
                            </div>

                            {/* Nicknames */}
                            <div>
                                <label className="flex items-center gap-2 text-sm font-medium text-[var(--color-text-secondary)] mb-2">
                                    <Tag className="w-4 h-4" />
                                    Nicknames
                                </label>
                                <input
                                    type="text"
                                    value={nicknames}
                                    onChange={(e) => setNicknames(e.target.value)}
                                    placeholder="e.g., Bob, Bobby (comma-separated)"
                                    className="w-full input-google"
                                />
                            </div>

                            {/* Phone Numbers */}
                            <div>
                                <label className="flex items-center gap-2 text-sm font-medium text-[var(--color-text-secondary)] mb-2">
                                    <Phone className="w-4 h-4" />
                                    Phone Numbers
                                </label>
                                <div className="space-y-2">
                                    {phoneNumbers.map((pn, idx) => (
                                        <div key={idx} className="flex gap-2 items-center">
                                            <input
                                                type="text"
                                                value={pn.label}
                                                onChange={(e) => {
                                                    const updated = [...phoneNumbers];
                                                    updated[idx] = { ...updated[idx], label: e.target.value };
                                                    setPhoneNumbers(updated);
                                                }}
                                                placeholder="Label"
                                                className="w-[30%] input-google text-sm"
                                            />
                                            <input
                                                type="tel"
                                                value={pn.number}
                                                onChange={(e) => {
                                                    const updated = [...phoneNumbers];
                                                    updated[idx] = { ...updated[idx], number: e.target.value };
                                                    setPhoneNumbers(updated);
                                                }}
                                                placeholder="Phone number"
                                                className="flex-1 input-google text-sm"
                                            />
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    if (phoneNumbers.length <= 1) {
                                                        setPhoneNumbers([{ number: "", label: "" }]);
                                                    } else {
                                                        setPhoneNumbers(phoneNumbers.filter((_, i) => i !== idx));
                                                    }
                                                }}
                                                className="p-1.5 rounded-full hover:bg-red-50 dark:hover:bg-red-950 transition-colors"
                                                aria-label="Remove phone number"
                                            >
                                                <Trash2 className="w-4 h-4 text-red-500" />
                                            </button>
                                        </div>
                                    ))}
                                    <button
                                        type="button"
                                        onClick={() => setPhoneNumbers([...phoneNumbers, { number: "", label: "" }])}
                                        className="flex items-center gap-2 text-sm text-[var(--color-primary)] hover:text-[var(--color-primary-hover)] transition-colors py-1"
                                    >
                                        <Plus className="w-4 h-4" />
                                        Add Phone
                                    </button>
                                </div>
                            </div>

                            {/* Facility Name */}
                            <div>
                                <label className="flex items-center gap-2 text-sm font-medium text-[var(--color-text-secondary)] mb-2">
                                    <MapPin className="w-4 h-4" />
                                    Facility Name
                                </label>
                                <input
                                    type="text"
                                    value={facilityName}
                                    onChange={(e) => setFacilityName(e.target.value)}
                                    placeholder="e.g., Sunrise Senior Living (optional)"
                                    className="w-full input-google"
                                />
                            </div>

                            {/* Address */}
                            <div>
                                <label className="flex items-center gap-2 text-sm font-medium text-[var(--color-text-secondary)] mb-2">
                                    <MapPin className="w-4 h-4" />
                                    Address
                                </label>
                                <input
                                    type="text"
                                    value={address}
                                    onChange={(e) => setAddress(e.target.value)}
                                    placeholder="Enter address"
                                    className="w-full input-google"
                                />
                            </div>

                            {/* Alternate Contacts */}
                            <div>
                                <label className="flex items-center gap-2 text-sm font-medium text-[var(--color-text-secondary)] mb-2">
                                    <Users className="w-4 h-4" />
                                    Alternate Contacts
                                </label>
                                <AlternateContactsEditor contacts={altContacts} onChange={setAltContacts} />
                            </div>

                            {/* Visit Type */}
                            <div>
                                <label className="flex items-center gap-2 text-sm font-medium text-[var(--color-text-secondary)] mb-2">
                                    <Tag className="w-4 h-4" />
                                    Visit Type
                                </label>
                                <VisitTypeSelect value={visitType} onChange={setVisitType} />
                            </div>
                        </>
                    )}

                    {/* Patient profile note — lives on the patient record, so it
                        banners every one of that patient's chips */}
                    {!isPersonal && patient && (
                        <div>
                            <label className="flex items-center gap-2 text-sm font-medium text-[var(--color-text-secondary)] mb-2">
                                <ClipboardList className="w-4 h-4" />
                                Patient Note
                                <span className="font-normal text-xs text-[var(--color-text-tertiary)]">
                                    shows on every appointment
                                </span>
                            </label>
                            <textarea
                                value={patientNotes}
                                onChange={(e) => setPatientNotes(e.target.value)}
                                rows={3}
                                placeholder="e.g., Gate code 4412. Dog in the yard."
                                className="w-full input-google resize-none"
                            />
                            <p className="mt-1 text-xs text-[var(--color-text-tertiary)]">
                                {chipPreviewLines.length > 0
                                    ? `Chip shows: "${chipPreviewLines.join(' / ')}"${
                                        chipPreviewLines.length > 1
                                            ? " — later lines only on longer appointments."
                                            : ""
                                    }`
                                    : "Nothing from this note will show on the chip."}
                            </p>
                        </div>
                    )}

                    {/* Chip note — shown as a banner on the appointment chip */}
                    <div>
                        <label className="flex items-center gap-2 text-sm font-medium text-[var(--color-text-secondary)] mb-2">
                            <FileText className="w-4 h-4" />
                            {isPersonal ? "Note" : "Appointment Note"}
                            {!isPersonal && (
                                <span className="font-normal text-xs text-[var(--color-text-tertiary)]">
                                    this visit only
                                </span>
                            )}
                        </label>
                        <ChipNoteEditor
                            editor={chipNoteEditor}
                            onRemovedFromAll={onClose}
                            placeholder={isPersonal ? "Add a note..." : "e.g., Call 15 min before"}
                        />
                    </div>

                    {/* Error message */}
                    {error && (
                        <p className="text-sm text-red-600 dark:text-red-400 bg-red-50 p-3 rounded">
                            {error}
                        </p>
                    )}

                    {/* Success message */}
                    {successMessage && (
                        <p className="text-sm text-green-700 bg-green-50 p-3 rounded">
                            {successMessage}
                        </p>
                    )}
                </div>

                {/* Footer */}
                <div className="flex justify-between px-6 py-4 border-t border-[var(--color-border)] sticky bottom-0 bg-[var(--color-surface)]">
                    {isPersonal && onDeleteAppointment ? (
                        <div className="flex gap-1">
                            <button
                                type="button"
                                disabled={isSaving}
                                className={`inline-flex items-center justify-center gap-1 px-3 py-1.5 text-sm font-medium rounded transition-all disabled:opacity-50 disabled:cursor-not-allowed ${
                                    confirmingDelete === "this"
                                        ? "text-white bg-red-600 hover:bg-red-700"
                                        : "text-red-600 hover:bg-red-50 dark:hover:bg-red-950"
                                }`}
                                onClick={async () => {
                                    if (confirmingDelete !== "this") {
                                        setConfirmingDelete("this");
                                        return;
                                    }
                                    setIsSaving(true);
                                    setError(null);
                                    try {
                                        await onDeleteAppointment(appointment.id);
                                        onClose();
                                    } catch (err) {
                                        setError(err instanceof Error ? err.message : "Failed to delete");
                                    } finally {
                                        setIsSaving(false);
                                    }
                                }}
                            >
                                <Trash2 className="w-3.5 h-3.5" />
                                {confirmingDelete === "this" ? "Confirm?" : "Delete"}
                            </button>
                            {siblingCount > 0 && (
                                <button
                                    type="button"
                                    disabled={isSaving}
                                    className={`inline-flex items-center justify-center gap-1 px-3 py-1.5 text-sm font-medium rounded transition-all disabled:opacity-50 disabled:cursor-not-allowed ${
                                        confirmingDelete === "all"
                                            ? "text-white bg-red-600 hover:bg-red-700"
                                            : "text-red-600 hover:bg-red-50 dark:hover:bg-red-950"
                                    }`}
                                    onClick={async () => {
                                        if (confirmingDelete !== "all") {
                                            setConfirmingDelete("all");
                                            return;
                                        }
                                        setIsSaving(true);
                                        setError(null);
                                        // Kept inside the try: the sibling lookup can
                                        // throw, and this handler has no outer catch.
                                        let batchOpen = false;
                                        try {
                                            const siblings = await appointmentDB.findRecurringSiblings(appointment);
                                            // One entry for the whole series.
                                            beginUndoBatch(
                                                "recurring-edit",
                                                `Deleted ${siblings.length + 1} recurring events`
                                            );
                                            batchOpen = true;

                                            for (const sibling of siblings) {
                                                await onDeleteAppointment(sibling.id, { immediate: true });
                                            }
                                            await onDeleteAppointment(appointment.id, { immediate: true });
                                            endUndoBatch();
                                            batchOpen = false;
                                            onClose();
                                        } catch (err) {
                                            if (batchOpen) abortUndoBatch();
                                            setError(err instanceof Error ? err.message : "Failed to delete events");
                                        } finally {
                                            setIsSaving(false);
                                        }
                                    }}
                                >
                                    <Trash2 className="w-3.5 h-3.5" />
                                    {confirmingDelete === "all" ? "Confirm?" : `Delete All (${siblingCount + 1})`}
                                </button>
                            )}
                        </div>
                    ) : <div />}
                    <div className="flex gap-2">
                    <Button variant="ghost" onClick={() => { setConfirmingDelete(null); onClose(); }} disabled={isSaving}>
                        Cancel
                    </Button>
                    <Button
                        variant="primary"
                        onClick={handleSave}
                        disabled={isSaving}
                        className="flex items-center gap-2"
                    >
                        {isSaving ? (
                            <>
                                <Loader2 className="w-4 h-4 animate-spin" />
                                Saving...
                            </>
                        ) : (
                            <>
                                <Save className="w-4 h-4" />
                                Save Changes
                            </>
                        )}
                    </Button>
                    </div>
                </div>
            </div>
        </div>
    );
}
