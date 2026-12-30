import { z } from "zod";

// =============================================================================
// API Response Schemas (Single source of truth - types derived via z.infer)
// =============================================================================

export const extractedAppointmentSchema = z.object({
  rawName: z.string().min(1),
  visitType: z.string().optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD format"),
  time: z.string().regex(/^\d{2}:\d{2}$/, "Must be HH:mm format"),
  duration: z.number().int().min(15).max(240),
  uncertain: z.boolean().optional(),
  notes: z.string().optional()
});

/** "9:00", "9:00 AM", "1:30pm" -> "HH:mm"; null when it isn't a time. */
function toClockTime(value: unknown): string | null {
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap])?\.?m?\.?$/i.exec(String(value ?? "").trim());
  if (!match) return null;
  let hours = Number(match[1]);
  const meridiem = match[3]?.toLowerCase();
  if (meridiem) {
    if (hours < 1 || hours > 12) return null;
    hours = (hours % 12) + (meridiem === "p" ? 12 : 0);
  }
  if (hours > 23 || Number(match[2]) > 59) return null;
  return `${String(hours).padStart(2, "0")}:${match[2]}`;
}

/**
 * Tidy one row read by the AI. Small slips (a 10-minute visit, "9:00", a null
 * field) are repaired, and guesses are marked uncertain so the user checks
 * them. Returns null when there is no usable name or date.
 */
function repairOcrRow(row: unknown): z.infer<typeof extractedAppointmentSchema> | null {
  if (!row || typeof row !== "object") return null;
  const raw = row as Record<string, unknown>;
  const text = (value: unknown) =>
    typeof value === "string" && value.trim() ? value.trim() : undefined;

  const time = toClockTime(raw.time);
  const minutes = raw.duration == null || raw.duration === "" ? NaN : Number(raw.duration);
  const duration = Number.isFinite(minutes)
    ? Math.min(240, Math.max(15, Math.round(minutes)))
    : 60;
  const guessed = time === null || (Number.isFinite(minutes) && duration !== minutes);

  const result = extractedAppointmentSchema.safeParse({
    rawName: text(raw.rawName),
    visitType: text(raw.visitType),
    date: text(raw.date),
    time: time ?? "09:00",
    duration,
    uncertain: guessed || raw.uncertain === true || undefined,
    notes: text(raw.notes)
  });
  return result.success ? result.data : null;
}

/** One bad row must not fail the whole scan; unusable rows are counted instead. */
export const ocrResponseSchema = z
  .object({
    appointments: z.array(z.unknown()),
    skippedRows: z.number().int().nonnegative().optional()
  })
  .transform(({ appointments, skippedRows = 0 }) => {
    const usable = appointments.map(repairOcrRow).filter((row) => row !== null);
    return {
      appointments: usable,
      skippedRows: skippedRows + appointments.length - usable.length
    };
  });

export const optimizeStopSchema = z.object({
  locationId: z.string(),
  order: z.number().int().positive(),
  driveTimeMinutes: z.number().int().nonnegative(),
  distanceMiles: z.number().nonnegative()
});

export const optimizeResponseSchema = z.object({
  optimizedOrder: z.array(optimizeStopSchema),
  totalDriveMinutes: z.number().int().nonnegative(),
  totalMiles: z.number().nonnegative()
});

export const geocodeResponseSchema = z.object({
  lat: z.number(),
  lng: z.number(),
  formattedAddress: z.string().optional()
});

export const aiMatchResponseSchema = z.object({
  matchedName: z.string().nullable(),
  confidence: z.number().min(0).max(100)
});

export const alternateContactSchema = z.object({
  firstName: z.string(),
  phone: z.string(),
  relationship: z.string().optional()
});

export const phoneEntrySchema = z.object({
  number: z.string(),
  label: z.string().optional(),
});

export const extractPatientResponseSchema = z.object({
  fullName: z.string().default(""),
  phone: z.string().default(""),
  alternateContacts: z.array(alternateContactSchema).default([]),
  address: z.string().default(""),
  facilityName: z.string().default(""),
  email: z.string().default(""),
  notes: z.string().default("")
});

export const distanceMatrixElementSchema = z.object({
  originId: z.string(),
  destinationId: z.string(),
  distanceMiles: z.number().nonnegative(),
  durationMinutes: z.number().int().nonnegative()
});

export const distanceMatrixResponseSchema = z.object({
  distances: z.array(distanceMatrixElementSchema)
});

// =============================================================================
// Google Sheets API Response Schemas
// =============================================================================

export const sheetValuesSchema = z.object({
  values: z.array(z.array(z.string())).default([]),
});

export const spreadsheetMetadataSchema = z.object({
  sheets: z.array(z.object({
    properties: z.object({
      sheetId: z.number().optional(),
      title: z.string().optional(),
    }).optional(),
  })).default([]),
});

// =============================================================================
// Google Calendar API Response Schemas
// =============================================================================

export const calendarEventListItemSchema = z.object({
  id: z.string().optional(),
  summary: z.string().optional(),
  location: z.string().optional(),
  description: z.string().optional(),
  start: z.object({ dateTime: z.string().optional() }).optional(),
  end: z.object({ dateTime: z.string().optional() }).optional(),
  extendedProperties: z.object({
    private: z.record(z.string(), z.string()).optional(),
  }).optional(),
});

export const calendarEventListResponseSchema = z.object({
  items: z.array(calendarEventListItemSchema).default([]),
  nextPageToken: z.string().optional(),
});

// =============================================================================
// Inferred Types (derived from schemas - never define these separately!)
// =============================================================================

export type ExtractedAppointment = z.infer<typeof extractedAppointmentSchema>;
export type OCRResponse = z.infer<typeof ocrResponseSchema>;
export type OptimizeStop = z.infer<typeof optimizeStopSchema>;
export type OptimizeResponse = z.infer<typeof optimizeResponseSchema>;
export type GeocodeResponse = z.infer<typeof geocodeResponseSchema>;
export type AIMatchResponse = z.infer<typeof aiMatchResponseSchema>;
export type AlternateContact = z.infer<typeof alternateContactSchema>;
export type PhoneEntry = z.infer<typeof phoneEntrySchema>;
export type ExtractPatientResponse = z.infer<typeof extractPatientResponseSchema>;
export type DistanceMatrixElement = z.infer<typeof distanceMatrixElementSchema>;
export type DistanceMatrixResponse = z.infer<typeof distanceMatrixResponseSchema>;
export type SheetValues = z.infer<typeof sheetValuesSchema>;
export type SpreadsheetMetadata = z.infer<typeof spreadsheetMetadataSchema>;
export type CalendarEventListItem = z.infer<typeof calendarEventListItemSchema>;
export type CalendarEventListResponse = z.infer<typeof calendarEventListResponseSchema>;

// =============================================================================
// Request Validation Schemas (for serverless endpoints)
// =============================================================================

/** Maximum image size: 4MB base64 encoded (~3MB raw) */
const MAX_IMAGE_BASE64_LENGTH = 4 * 1024 * 1024 * 1.34; // ~5.36M chars

export const ocrRequestSchema = z.object({
  image: z
    .string()
    .min(100, "Image data is too short to be valid")
    .max(MAX_IMAGE_BASE64_LENGTH, "Image exceeds maximum size of 4MB")
    .refine(
      (val) => val.startsWith("data:image/"),
      "Image must be a valid data URL"
    ),
  targetWeekStart: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD format"),
  /**
   * The user's configured visit type codes, sent to sharpen OCR extraction.
   * Optional: absent, the prompt is byte-identical to the previous version, so
   * a service-worker-cached old client keeps working.
   */
  visitTypeCodes: z
    .array(z.string().regex(/^[A-Z][A-Z0-9]{1,9}$/))
    .max(60)
    .optional()
});

export const optimizeRequestSchema = z.object({
  locations: z.array(
    z.object({
      id: z.string(),
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180)
    })
  ).min(1, "At least one location is required"),
  startLocation: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180)
  })
});

export const geocodeRequestSchema = z.object({
  address: z.string().min(5, "Address is too short")
});

export const matchPatientRequestSchema = z.object({
  ocrName: z.string().min(1, "Name is required"),
  candidateNames: z.array(z.string()).min(1, "At least one candidate is required")
});

export const extractPatientRequestSchema = z.object({
  referralText: z.string().min(10, "Referral text is too short")
});

export const distanceMatrixRequestSchema = z.object({
  locations: z.array(
    z.object({
      id: z.string(),
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180)
    })
  ).min(2, "At least two locations are required").max(25, "Maximum 25 locations")
});

// Request types
export type OCRRequest = z.infer<typeof ocrRequestSchema>;
export type OptimizeRequest = z.infer<typeof optimizeRequestSchema>;
export type GeocodeRequest = z.infer<typeof geocodeRequestSchema>;
export type MatchPatientRequest = z.infer<typeof matchPatientRequestSchema>;
export type ExtractPatientRequest = z.infer<typeof extractPatientRequestSchema>;
export type DistanceMatrixRequest = z.infer<typeof distanceMatrixRequestSchema>;

// =============================================================================
// Backup File
// =============================================================================

// Checks what the app relies on and keeps every other field as it was saved.
const recordDates = { createdAt: z.coerce.date(), updatedAt: z.coerce.date() };
const isoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const backupFileSchema = z.object({
  app: z.literal("pt-scheduler"),
  version: z.literal(1, {
    errorMap: () => ({ message: "made by a newer version of the app; update the app first" })
  }),
  exportedAt: z.coerce.date(),
  patients: z.array(
    z.object({
      id: z.string().min(1),
      fullName: z.string(),
      nicknames: z.array(z.string()).default([]),
      phoneNumbers: z.array(phoneEntrySchema).default([]),
      alternateContacts: z.array(alternateContactSchema).default([]),
      address: z.string().default(""),
      status: z.enum(["active", "discharged", "evaluation", "for-other-pt"]),
      notes: z.string().default(""),
      forOtherPtAt: z.coerce.date().optional(),
      ...recordDates
    }).passthrough()
  ),
  appointments: z.array(
    z.object({
      id: z.string().min(1),
      patientId: z.string().min(1),
      date: isoDateSchema,
      startTime: z.string().regex(/^\d{2}:\d{2}$/),
      duration: z.number().positive(),
      status: z.enum(["scheduled", "completed", "cancelled", "no-show", "on-hold"]),
      visitType: z.string().nullable().default(null),
      ...recordDates
    }).passthrough()
  ),
  dayNotes: z.array(
    z.object({ id: z.string().min(1), date: isoDateSchema, text: z.string(), ...recordDates }).passthrough()
  ),
  visitTypes: z.array(
    z.object({ code: z.string().min(1), label: z.string(), bg: z.string(), ...recordDates }).passthrough()
  ),
  quickNotes: z.array(z.object({ id: z.string(), text: z.string(), updatedAt: z.coerce.date() })),
  settings: z.object({
    spreadsheetId: z.string(),
    calendarId: z.string(),
    homeBase: z.object({ address: z.string(), lat: z.number(), lng: z.number() })
  })
});

// =============================================================================
// Parsing Helper
// =============================================================================

export function parseWithSchema<T>(
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  data: unknown,
  context: string
): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
      .join("; ");
    throw new Error(`${context} validation failed: ${details}`);
  }
  return result.data;
}
