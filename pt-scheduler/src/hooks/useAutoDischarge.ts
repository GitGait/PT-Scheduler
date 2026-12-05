import { useEffect } from "react";
import { appointmentDB, patientDB } from "../db/operations";
import { usePatientStore } from "../stores/patientStore";
import { recordUndo } from "../stores/undoStore";
import { toLocalIsoDate } from "../utils/scheduling";
import type { Appointment, BuiltInVisitTypeCode } from "../types";

// Behavioural contract: these codes trigger auto-discharge. Users can rename,
// recolor or hide them, but the codes themselves are compile-time constants,
// so a typo here is a build error.
const DISCHARGE_CODES: BuiltInVisitTypeCode[] = ["PT18", "PT19"];

const COOLDOWN_KEY = "ptScheduler.lastAutoDischargeCheck";
const COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6 hours

// Discharge visits that auto-discharge has already acted on. Each visit gets
// one chance: if the therapist reactivates the patient afterwards, that choice
// sticks instead of being reverted on the next 6-hourly run.
const HANDLED_KEY = "ptScheduler.autoDischargeHandled";
const HANDLED_KEEP_MS = 60 * 24 * 60 * 60 * 1000; // longer than the 28-day lookback

function loadHandled(): Record<string, number> {
  try {
    const raw = localStorage.getItem(HANDLED_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function saveHandled(handled: Record<string, number>): void {
  const cutoff = Date.now() - HANDLED_KEEP_MS;
  const kept = Object.fromEntries(
    Object.entries(handled).filter(([, at]) => typeof at === "number" && at >= cutoff)
  );
  localStorage.setItem(HANDLED_KEY, JSON.stringify(kept));
}

/**
 * Given an appointment date string (YYYY-MM-DD), return the Saturday of that week.
 * Week runs Mon–Sat, so Saturday is day 6 (getDay() === 6).
 */
export function getSaturdayOfWeek(dateStr: string): Date {
  const date = new Date(`${dateStr}T12:00:00`);
  const dayOfWeek = date.getDay(); // 0=Sun, 1=Mon, ..., 6=Sat
  // If Sunday (0), Saturday was yesterday (-1 day)
  // If Monday (1), Saturday is +5 days
  // If Saturday (6), it's already Saturday (+0)
  const daysUntilSaturday = dayOfWeek === 0 ? -1 : 6 - dayOfWeek;
  const saturday = new Date(date);
  saturday.setDate(saturday.getDate() + daysUntilSaturday);
  return saturday;
}

/**
 * Find PT18/PT19 appointments from the last 28 days and discharge patients
 * whose discharge visit week's Saturday has passed.
 */
export async function processAutoDischarges(): Promise<number> {
  const today = new Date();
  const todayStr = toLocalIsoDate(today);

  // Look back 28 days for PT18/PT19 appointments
  const lookbackDate = new Date(today);
  lookbackDate.setDate(lookbackDate.getDate() - 28);
  const lookbackStr = toLocalIsoDate(lookbackDate);

  const appointments = await appointmentDB.byRange(lookbackStr, todayStr);

  // Filter to PT18/PT19 appointments that are scheduled or completed (not cancelled/no-show)
  const dischargeAppointments = appointments.filter(
    (appt: Appointment) =>
      (appt.visitType !== null && (DISCHARGE_CODES as string[]).includes(appt.visitType)) &&
      (appt.status === "scheduled" || appt.status === "completed")
  );

  let dischargedCount = 0;
  const handled = loadHandled();

  for (const appt of dischargeAppointments) {
    if (handled[appt.id]) continue;

    const saturday = getSaturdayOfWeek(appt.date);
    const saturdayStr = toLocalIsoDate(saturday);

    // Only discharge if today >= Saturday of that appointment's week
    if (todayStr < saturdayStr) continue;

    const patient = await patientDB.get(appt.patientId);
    if (!patient) continue;

    if (patient.status === "discharged" || patient.status === "for-other-pt") {
      // Already handled by hand. Remember it, so a later reactivation sticks.
      handled[appt.id] = Date.now();
      continue;
    }

    // A visit booked after the discharge visit means the patient was
    // readmitted (recert, new episode) — leave them active.
    const laterVisit = (await appointmentDB.byPatient(appt.patientId)).some(
      (other) =>
        other.id !== appt.id &&
        other.date > appt.date &&
        (other.status === "scheduled" || other.status === "completed")
    );
    if (laterVisit) continue;

    const previousStatus = patient.status;
    await usePatientStore.getState().discharge(appt.patientId);
    handled[appt.id] = Date.now();
    if (!usePatientStore.getState().error) {
      recordUndo({
        kind: "patient",
        patientId: appt.patientId,
        before: { status: previousStatus },
        after: { status: "discharged" },
      });
      dischargedCount++;
    }
  }

  saveHandled(handled);
  return dischargedCount;
}

/**
 * Hook that runs auto-discharge on mount with a 6-hour cooldown.
 */
export function useAutoDischarge(): void {
  useEffect(() => {
    const lastCheck = localStorage.getItem(COOLDOWN_KEY);
    if (lastCheck) {
      const elapsed = Date.now() - Number(lastCheck);
      if (elapsed < COOLDOWN_MS) return;
    }

    processAutoDischarges()
      .then(() => {
        localStorage.setItem(COOLDOWN_KEY, String(Date.now()));
      })
      .catch((err) => {
        console.error("[AutoDischarge] Failed:", err);
      });
  }, []);
}
