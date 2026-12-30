import { useEffect, useState } from "react";
import { useParams, useNavigate } from "react-router-dom";
import { usePatientStore } from "../stores";
import { Card, CardHeader } from "../components/ui/Card";
import { Button } from "../components/ui/Button";
import { AlternateContactsEditor, cleanAlternateContacts } from "../components/ui/AlternateContactsEditor";
import { VisitHistoryCard } from "../components/VisitHistoryCard";
import type { Patient, PatientStatus } from "../types";
import type { AlternateContact } from "../utils/validation";
import { Phone, Navigation, Edit2, X, Trash2, Mail } from "lucide-react";
import { confirmPatientDelete } from "../utils/patientName";
import { joinEmailToNotes, splitEmailFromNotes } from "../utils/chipNoteText";
import { useUnsavedChangesGuard } from "../hooks/useUnsavedChangesGuard";

interface EditFormData {
    fullName: string;
    nicknames: string;
    phoneNumbers: { number: string; label: string }[];
    alternateContacts: AlternateContact[];
    address: string;
    facilityName: string;
    email: string;
    notes: string;
    status: PatientStatus;
}

function toEditForm(patient: Patient): EditFormData {
    // The email has its own field, so keep its copy out of the notes box.
    const fromNotes = splitEmailFromNotes(patient.notes);
    return {
        fullName: patient.fullName,
        nicknames: patient.nicknames.join(", "),
        phoneNumbers: patient.phoneNumbers.length > 0
            ? patient.phoneNumbers.map((pn) => ({ number: pn.number, label: pn.label ?? "" }))
            : [{ number: "", label: "" }],
        alternateContacts: patient.alternateContacts.map((c) => ({ ...c })),
        address: patient.address,
        facilityName: patient.facilityName || "",
        email: patient.email || fromNotes.email,
        notes: fromNotes.notes,
        status: patient.status,
    };
}

export function PatientDetailPage() {
    const { id } = useParams<{ id: string }>();
    const navigate = useNavigate();
    const { patients, loadAll, update, discharge, markForOtherPt, reactivate, delete: deletePatient } = usePatientStore();
    const [patient, setPatient] = useState<Patient | null>(null);
    const [isEditing, setIsEditing] = useState(false);
    const [formData, setFormData] = useState<EditFormData | null>(null);
    const [formError, setFormError] = useState<string | null>(null);
    const [isSaving, setIsSaving] = useState(false);
    const [isStatusBusy, setIsStatusBusy] = useState(false);
    const [statusMessage, setStatusMessage] = useState<{
        patientId: string;
        text: string;
        isError?: boolean;
        undo?: () => Promise<void>;
    } | null>(null);
    // The form as it was when editing started, to tell real edits apart.
    const [editBaseline, setEditBaseline] = useState<string | null>(null);

    const isEditDirty = isEditing && formData !== null && JSON.stringify(formData) !== editBaseline;
    // The header X and phone Back ask before dropping edits.
    const { requestClose: requestCancelEdit } = useUnsavedChangesGuard({
        open: isEditing,
        isDirty: isEditDirty,
        onDiscard: () => {
            setFormError(null);
            setIsEditing(false);
        },
    });

    useEffect(() => {
        loadAll();
    }, [loadAll]);

    useEffect(() => {
        const found = patients.find((p) => p.id === id);
        setPatient(found ?? null);
        if (found && !isEditing) {
            setFormData(toEditForm(found));
        }
    }, [id, patients, isEditing]);

    if (!patient) {
        return (
            <div className="p-4 text-center">
                <p className="text-[var(--color-text-secondary)]">Patient not found</p>
                <Button variant="secondary" className="mt-4" onClick={() => navigate("/patients")}>
                    Back to Patients
                </Button>
            </div>
        );
    }

    /** Change status with one tap, then offer Undo or show what went wrong. */
    const changeStatus = async (change: (id: string) => Promise<void>, doneText: string) => {
        const { id: patientId, status, forOtherPtAt } = patient;
        setIsStatusBusy(true);
        setStatusMessage(null);
        try {
            await change(patientId);
            // These store actions put errors in the store instead of throwing.
            const error = usePatientStore.getState().error;
            if (error) {
                setStatusMessage({ patientId, text: `Nothing was changed: ${error}`, isError: true });
                return;
            }
            const undo = async () => {
                try {
                    await update(patientId, { status, forOtherPtAt }, { record: false });
                    setStatusMessage(null);
                } catch (err) {
                    const reason = err instanceof Error ? err.message : "unknown error";
                    setStatusMessage({ patientId, text: `Couldn't undo: ${reason}`, isError: true });
                }
            };
            setStatusMessage({ patientId, text: doneText, undo });
        } finally {
            setIsStatusBusy(false);
        }
    };

    const handleStatusToggle = () =>
        patient.status === "active" || patient.status === "evaluation"
            ? changeStatus(discharge, `Discharged ${patient.fullName}.`)
            : changeStatus(reactivate, `Reactivated ${patient.fullName}.`);

    const handleMarkForOtherPt = () =>
        changeStatus(markForOtherPt, `Marked ${patient.fullName} for another PT.`);

    const handleStartEdit = () => {
        const initial = toEditForm(patient);
        setStatusMessage(null);
        setFormData(initial);
        setEditBaseline(JSON.stringify(initial));
        setFormError(null);
        setIsEditing(true);
    };

    const handleInputChange = (field: keyof EditFormData, value: EditFormData[keyof EditFormData]) => {
        setFormData((prev) => prev ? { ...prev, [field]: value } : null);
    };

    const handleSaveEdit = async () => {
        if (!formData) return;

        if (!formData.fullName.trim()) {
            setFormError("Patient name is required.");
            return;
        }

        setIsSaving(true);
        setFormError(null);

        try {
            const changes: Partial<Omit<Patient, "id" | "createdAt">> = {
                fullName: formData.fullName.trim(),
                nicknames: formData.nicknames
                    .split(",")
                    .map((n) => n.trim())
                    .filter(Boolean),
                phoneNumbers: formData.phoneNumbers
                    .filter((pn) => pn.number.trim())
                    .map((pn) => {
                        const label = pn.label.trim();
                        return label ? { number: pn.number.trim(), label } : { number: pn.number.trim() };
                    }),
                alternateContacts: cleanAlternateContacts(formData.alternateContacts),
                address: formData.address.trim(),
                facilityName: formData.facilityName.trim() || undefined,
                email: formData.email.trim() || undefined,
                notes: joinEmailToNotes(formData.notes, formData.email),
                status: formData.status,
            };
            if (formData.status === "for-other-pt" && patient.status !== "for-other-pt") {
                changes.forOtherPtAt = new Date();
            } else if (formData.status !== "for-other-pt") {
                changes.forOtherPtAt = undefined;
            }
            await update(patient.id, changes);
            setIsEditing(false);
        } catch (err) {
            setFormError(err instanceof Error ? err.message : "Failed to update patient.");
        } finally {
            setIsSaving(false);
        }
    };

    const handleDelete = async () => {
        const { confirmed, deleteVisits } = await confirmPatientDelete(patient);
        if (!confirmed) return;

        try {
            await deletePatient(patient.id, { deleteVisits });
            navigate("/patients");
        } catch (err) {
            setFormError(err instanceof Error ? err.message : "Failed to delete patient.");
        }
    };

    const buildPhoneHref = (phone?: string) => {
        if (!phone) return null;
        return `tel:${phone.replace(/[^\d+]/g, "")}`;
    };

    if (isEditing && formData) {
        return (
            <div className="pb-20 max-w-2xl mx-auto">
                {/* Edit Header */}
                <div className="bg-[var(--color-surface)] p-4 border-b border-[var(--color-border)] sticky top-0 z-10">
                    <div className="flex items-center justify-between">
                        <button
                            onClick={requestCancelEdit}
                            className="text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]"
                            aria-label="Cancel editing"
                        >
                            <X className="w-6 h-6" />
                        </button>
                        <h1 className="text-lg font-medium text-[var(--color-text-primary)]">Edit Patient</h1>
                        <Button
                            variant="primary"
                            size="sm"
                            onClick={() => void handleSaveEdit()}
                            disabled={isSaving}
                        >
                            {isSaving ? "Saving..." : "Save"}
                        </Button>
                    </div>
                </div>

                <div className="p-4 space-y-4">
                    <div>
                        <label className="block text-sm font-medium text-[var(--color-text-secondary)] mb-1">
                            Full Name *
                        </label>
                        <input
                            type="text"
                            value={formData.fullName}
                            onChange={(e) => handleInputChange("fullName", e.target.value)}
                            className="w-full input-google"
                            autoFocus
                        />
                    </div>

                    <div>
                        <label className="block text-sm font-medium text-[var(--color-text-secondary)] mb-1">
                            Nicknames
                        </label>
                        <input
                            type="text"
                            value={formData.nicknames}
                            onChange={(e) => handleInputChange("nicknames", e.target.value)}
                            className="w-full input-google"
                            placeholder="Janie, Jan (comma separated)"
                        />
                    </div>

                    <div>
                        <label className="block text-sm font-medium text-[var(--color-text-secondary)] mb-1">
                            Phone Numbers
                        </label>
                        <div className="space-y-2">
                            {formData.phoneNumbers.map((pn, idx) => (
                                <div key={idx} className="flex gap-2 items-center">
                                    <input
                                        type="text"
                                        value={pn.label}
                                        onChange={(e) => {
                                            const updated = [...formData.phoneNumbers];
                                            updated[idx] = { ...updated[idx], label: e.target.value };
                                            handleInputChange("phoneNumbers", updated);
                                        }}
                                        className="w-[30%] input-google"
                                        placeholder="Label (optional)"
                                    />
                                    <input
                                        type="tel"
                                        value={pn.number}
                                        onChange={(e) => {
                                            const updated = [...formData.phoneNumbers];
                                            updated[idx] = { ...updated[idx], number: e.target.value };
                                            handleInputChange("phoneNumbers", updated);
                                        }}
                                        className="flex-1 input-google"
                                        placeholder="555-123-4567"
                                    />
                                    <button
                                        type="button"
                                        onClick={() => {
                                            if (formData.phoneNumbers.length <= 1) {
                                                handleInputChange("phoneNumbers", [{ number: "", label: "" }]);
                                            } else {
                                                handleInputChange(
                                                    "phoneNumbers",
                                                    formData.phoneNumbers.filter((_, i) => i !== idx)
                                                );
                                            }
                                        }}
                                        className="p-1.5 rounded-full hover:bg-red-50 dark:hover:bg-red-950 transition-colors"
                                        aria-label="Remove phone number"
                                    >
                                        <X className="w-4 h-4 text-red-500" />
                                    </button>
                                </div>
                            ))}
                            <button
                                type="button"
                                onClick={() =>
                                    handleInputChange("phoneNumbers", [
                                        ...formData.phoneNumbers,
                                        { number: "", label: "" },
                                    ])
                                }
                                className="text-sm text-[var(--color-primary)] hover:underline"
                            >
                                + Add phone number
                            </button>
                        </div>
                    </div>

                    <div>
                        <label className="block text-sm font-medium text-[var(--color-text-secondary)] mb-1">
                            Alternate Contacts
                        </label>
                        <AlternateContactsEditor
                            contacts={formData.alternateContacts}
                            onChange={(next) => handleInputChange("alternateContacts", next)}
                        />
                    </div>

                    <div>
                        <label className="block text-sm font-medium text-[var(--color-text-secondary)] mb-1">
                            Facility Name
                        </label>
                        <input
                            type="text"
                            value={formData.facilityName}
                            onChange={(e) => handleInputChange("facilityName", e.target.value)}
                            className="w-full input-google"
                            placeholder="e.g., Sunrise Senior Living (optional)"
                        />
                    </div>

                    <div>
                        <label className="block text-sm font-medium text-[var(--color-text-secondary)] mb-1">
                            Address
                        </label>
                        <input
                            type="text"
                            value={formData.address}
                            onChange={(e) => handleInputChange("address", e.target.value)}
                            className="w-full input-google"
                        />
                    </div>

                    <div>
                        <label
                            htmlFor="edit-patient-email"
                            className="block text-sm font-medium text-[var(--color-text-secondary)] mb-1"
                        >
                            Email
                        </label>
                        <input
                            id="edit-patient-email"
                            type="email"
                            value={formData.email}
                            onChange={(e) => handleInputChange("email", e.target.value)}
                            className="w-full input-google"
                            placeholder="name@example.com"
                        />
                    </div>

                    <div>
                        <label className="block text-sm font-medium text-[var(--color-text-secondary)] mb-1">
                            Status
                        </label>
                        <select
                            value={formData.status}
                            onChange={(e) =>
                                handleInputChange("status", e.target.value as PatientStatus)
                            }
                            className="w-full input-google"
                        >
                            <option value="active">Active</option>
                            <option value="evaluation">Evaluation</option>
                            <option value="for-other-pt">For Other PT</option>
                            <option value="discharged">Discharged</option>
                        </select>
                    </div>

                    <div>
                        <label className="block text-sm font-medium text-[var(--color-text-secondary)] mb-1">
                            Notes
                        </label>
                        <textarea
                            value={formData.notes}
                            onChange={(e) => handleInputChange("notes", e.target.value)}
                            className="w-full input-google resize-none"
                            rows={4}
                        />
                    </div>

                    {formError && (
                        <p className="text-sm text-red-600 dark:text-red-400">{formError}</p>
                    )}

                    {/* Danger Zone */}
                    <div className="pt-4 border-t border-[var(--color-border)]">
                        <Button
                            variant="danger"
                            onClick={() => void handleDelete()}
                            className="w-full"
                        >
                            <Trash2 className="w-4 h-4 mr-2" />
                            Delete Patient
                        </Button>
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div className="pb-20 max-w-2xl mx-auto">
            {/* Header */}
            <div className="bg-[var(--color-surface)] p-4 border-b border-[var(--color-border)]">
                <div className="flex items-center justify-between">
                    <button
                        onClick={() => navigate("/patients")}
                        className="text-[var(--color-primary)] hover:underline"
                        aria-label="Back to patients"
                    >
                        ← Back
                    </button>
                    <button
                        onClick={handleStartEdit}
                        className="w-9 h-9 flex items-center justify-center rounded-full hover:bg-[var(--color-surface-hover)] text-[var(--color-text-secondary)]"
                        aria-label="Edit patient"
                    >
                        <Edit2 className="w-5 h-5" />
                    </button>
                </div>
                <h1 className="text-xl font-medium text-[var(--color-text-primary)] mt-2">{patient.fullName}</h1>
                <span
                    className={`inline-block px-2 py-0.5 rounded text-xs font-medium mt-1 ${patient.status === "active"
                            ? "bg-green-100 dark:bg-green-950 text-green-700 dark:text-green-300"
                            : patient.status === "evaluation"
                            ? "bg-amber-100 dark:bg-amber-950 text-amber-600 dark:text-amber-400"
                            : patient.status === "for-other-pt"
                            ? "bg-blue-100 dark:bg-blue-950 text-blue-700 dark:text-blue-300"
                            : "bg-[var(--color-border-light)] text-[var(--color-text-secondary)]"
                        }`}
                >
                    {patient.status === "for-other-pt" ? "For Other PT" : patient.status}
                </span>
            </div>

            <div className="p-4 space-y-4">
                {/* Contact Info */}
                <Card>
                    <CardHeader title="Contact" />
                    <div className="space-y-2">
                        {patient.phoneNumbers.length > 0 ? (
                            patient.phoneNumbers.map((pn, idx) => (
                                <a
                                    key={idx}
                                    href={buildPhoneHref(pn.number)!}
                                    className="flex items-center gap-2 text-[var(--color-primary)] hover:underline"
                                >
                                    <Phone className="w-4 h-4" />
                                    {pn.label ? `${pn.label}: ${pn.number}` : pn.number}
                                </a>
                            ))
                        ) : (
                            <p className="text-[var(--color-text-secondary)] text-sm">No phone number</p>
                        )}
                        {patient.email && (
                            <a
                                href={`mailto:${patient.email}`}
                                className="flex items-center gap-2 text-[var(--color-primary)] hover:underline"
                            >
                                <Mail className="w-4 h-4" /> {patient.email}
                            </a>
                        )}
                    </div>
                </Card>

                {/* Alternate Contacts */}
                {patient.alternateContacts.length > 0 && (
                    <Card>
                        <CardHeader title="Alternate Contacts" />
                        <div className="space-y-2">
                            {patient.alternateContacts.map((contact, index) => (
                                <div key={index} className="flex items-center justify-between">
                                    <span className="text-[var(--color-text-primary)]">
                                        {contact.firstName}
                                        {contact.relationship && (
                                            <span className="text-[var(--color-text-secondary)] text-sm ml-1">
                                                ({contact.relationship})
                                            </span>
                                        )}
                                    </span>
                                    <a
                                        href={buildPhoneHref(contact.phone) ?? "#"}
                                        className="text-[var(--color-primary)] hover:underline"
                                    >
                                        {contact.phone}
                                    </a>
                                </div>
                            ))}
                        </div>
                    </Card>
                )}

                {/* Address */}
                {(patient.address || patient.facilityName) && (
                    <Card>
                        <CardHeader title="Address" />
                        {patient.facilityName && (
                            <p className="text-sm font-medium text-[var(--color-text-primary)] mb-1">
                                {patient.facilityName}
                            </p>
                        )}
                        {patient.address && (
                            <>
                                <a
                                    href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(patient.address)}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="block text-[var(--color-text-primary)] hover:text-[var(--color-primary)] hover:underline"
                                >
                                    {patient.address}
                                </a>
                                <a
                                    href={`https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(patient.address)}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-block mt-2"
                                >
                                    <Button size="sm" variant="primary">
                                        <Navigation className="w-4 h-4 mr-1" />
                                        Navigate
                                    </Button>
                                </a>
                            </>
                        )}
                    </Card>
                )}

                {/* Nicknames */}
                {patient.nicknames.length > 0 && (
                    <Card>
                        <CardHeader title="Nicknames" />
                        <p className="text-[var(--color-text-primary)]">{patient.nicknames.join(", ")}</p>
                    </Card>
                )}

                {/* Notes */}
                {patient.notes && (
                    <Card>
                        <CardHeader title="Notes" />
                        <p className="text-[var(--color-text-primary)] whitespace-pre-wrap">{patient.notes}</p>
                    </Card>
                )}

                <VisitHistoryCard key={patient.id} patientId={patient.id} />

                {statusMessage?.patientId === patient.id && (
                    <div
                        role="status"
                        className={`flex items-center justify-between gap-3 rounded border p-3 text-sm ${statusMessage.isError
                                ? "border-amber-500 dark:border-amber-400 bg-amber-50 dark:bg-amber-950 text-amber-700 dark:text-amber-300"
                                : "border-green-600 dark:border-green-400 bg-green-50 dark:bg-green-950 text-green-700 dark:text-green-300"
                            }`}
                    >
                        <span>{statusMessage.text}</span>
                        {statusMessage.undo && (
                            <button
                                type="button"
                                onClick={() => void statusMessage.undo?.()}
                                className="shrink-0 font-semibold underline"
                            >
                                Undo
                            </button>
                        )}
                    </div>
                )}

                {/* Actions */}
                <div className="flex gap-3">
                    <Button variant="secondary" className="flex-1" onClick={handleStartEdit}>
                        <Edit2 className="w-4 h-4 mr-2" />
                        Edit
                    </Button>
                    {patient.status !== "for-other-pt" && patient.status !== "discharged" && (
                        <Button
                            variant="secondary"
                            className="flex-1"
                            onClick={() => void handleMarkForOtherPt()}
                            disabled={isStatusBusy}
                        >
                            Other PT
                        </Button>
                    )}
                    <Button
                        variant={patient.status === "active" || patient.status === "evaluation" ? "danger" : "primary"}
                        className="flex-1"
                        onClick={() => void handleStatusToggle()}
                        disabled={isStatusBusy}
                    >
                        {patient.status === "active" || patient.status === "evaluation"
                            ? "Discharge"
                            : "Reactivate"}
                    </Button>
                </div>
            </div>
        </div>
    );
}
