/**
 * Shared scheduling utilities for time, distance, and visit type handling.
 */

import { format } from "date-fns";
import type { Appointment } from "../types";

// Home Base Configuration
// Note: Home base should be configured via Settings page and stored in localStorage.
// The environment variables provide fallback defaults.
const HOME_BASE_STORAGE_KEY = "ptScheduler.homeBase";

interface HomeBaseConfig {
    address: string;
    lat: number;
    lng: number;
}

const DEFAULT_HOME_BASE: HomeBaseConfig = {
    address: import.meta.env.VITE_HOME_BASE_ADDRESS || "",
    lat: parseFloat(import.meta.env.VITE_HOME_BASE_LAT) || 0,
    lng: parseFloat(import.meta.env.VITE_HOME_BASE_LNG) || 0,
};

/**
 * Get the configured home base address and coordinates.
 * Loads from localStorage, falls back to environment variables.
 */
export function getHomeBase(): HomeBaseConfig {
    if (typeof window === "undefined") {
        return DEFAULT_HOME_BASE;
    }

    try {
        const raw = window.localStorage.getItem(HOME_BASE_STORAGE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw) as Partial<HomeBaseConfig>;
            if (parsed.address && typeof parsed.lat === "number" && typeof parsed.lng === "number") {
                return {
                    address: parsed.address,
                    lat: parsed.lat,
                    lng: parsed.lng,
                };
            }
        }
    } catch {
        // Ignore parse errors
    }

    return DEFAULT_HOME_BASE;
}

/**
 * Save home base configuration to localStorage.
 */
export function setHomeBase(config: HomeBaseConfig): void {
    if (typeof window === "undefined") {
        return;
    }

    window.localStorage.setItem(HOME_BASE_STORAGE_KEY, JSON.stringify(config));
}

/**
 * Check if home base is configured.
 */
export function isHomeBaseConfigured(): boolean {
    const config = getHomeBase();
    return Boolean(config.address && config.lat !== 0 && config.lng !== 0);
}

// Constants
export const SLOT_MINUTES = 15;
export const SCHEDULE_START_HOUR = 7;
export const SCHEDULE_START_MINUTE = 30;
export const DAY_START_MINUTES = SCHEDULE_START_HOUR * 60 + SCHEDULE_START_MINUTE; // 7:30 AM
export const OPTIMIZE_START_HOUR = 9;
export const OPTIMIZE_START_MINUTES = OPTIMIZE_START_HOUR * 60; // 9:00 AM - default start time for optimized routes
export const DAY_END_MINUTES = 20 * 60; // 8:00 PM
export const SLOT_HEIGHT_PX = 48;
export const MIN_DURATION_MINUTES = 15;
export const EARTH_RADIUS_MILES = 3958.8;
export const AVERAGE_DRIVE_SPEED_MPH = 30;

/**
 * Convert degrees to radians.
 */
export function toRadians(degrees: number): number {
    return degrees * (Math.PI / 180);
}

/**
 * Calculate distance in miles between two coordinate points using Haversine formula.
 */
export function calculateMilesBetweenCoordinates(
    from: { lat: number; lng: number },
    to: { lat: number; lng: number }
): number {
    const deltaLat = toRadians(to.lat - from.lat);
    const deltaLng = toRadians(to.lng - from.lng);
    const fromLat = toRadians(from.lat);
    const toLat = toRadians(to.lat);

    const a =
        Math.sin(deltaLat / 2) * Math.sin(deltaLat / 2) +
        Math.cos(fromLat) * Math.cos(toLat) * Math.sin(deltaLng / 2) * Math.sin(deltaLng / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return EARTH_RADIUS_MILES * c;
}

/**
 * Estimate drive time in minutes given distance in miles.
 */
export function estimateDriveMinutes(miles: number): number {
    if (miles <= 0) {
        return 0;
    }
    return Math.max(1, Math.round((miles / AVERAGE_DRIVE_SPEED_MPH) * 60));
}

/**
 * The minutes of the day the grid must cover to show every item: the normal
 * day, widened to whole hours for anything earlier or later.
 */
export function getVisibleDayRange(items: { start: number; end: number }[]): { start: number; end: number } {
    const earliest = Math.min(DAY_START_MINUTES, ...items.map((i) => i.start));
    const latest = Math.max(DAY_END_MINUTES, ...items.map((i) => i.end));
    return {
        start: earliest < DAY_START_MINUTES ? Math.max(0, Math.floor(earliest / 60) * 60) : DAY_START_MINUTES,
        end: Math.min(24 * 60, Math.ceil(latest / 60) * 60),
    };
}

/**
 * Convert time string (HH:MM) to minutes since midnight.
 */
export function timeStringToMinutes(time: string): number {
    const [hoursPart, minutesPart] = time.split(":");
    const hours = Number(hoursPart);
    const minutes = Number(minutesPart);
    if (!Number.isFinite(hours) || !Number.isFinite(minutes)) {
        return 0;
    }
    return hours * 60 + minutes;
}

/**
 * Convert minutes since midnight to time string (HH:MM).
 */
export function minutesToTimeString(totalMinutes: number): string {
    const bounded = Math.max(0, Math.min(23 * 60 + 59, totalMinutes));
    const hours = Math.floor(bounded / 60);
    const minutes = bounded % 60;
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

/**
 * Format minutes to 12-hour display format (e.g., "7 AM", "12 PM").
 */
export function formatAxisTime(minutes: number): string {
    const hours24 = Math.floor(minutes / 60);
    const meridiem = hours24 >= 12 ? "PM" : "AM";
    const hours12 = ((hours24 + 11) % 12) + 1;
    return `${hours12} ${meridiem}`;
}

/**
 * Check if a time string is aligned to quarter-hour boundaries.
 */
export function isValidQuarterHour(time: string): boolean {
    const [hoursPart, minutesPart] = time.split(":");
    const hours = Number(hoursPart);
    const minutes = Number(minutesPart);

    if (!Number.isFinite(hours) || !Number.isFinite(minutes)) {
        return false;
    }

    return minutes % SLOT_MINUTES === 0;
}

/**
 * Parse a local ISO date string (YYYY-MM-DD) into a Date at noon local time.
 * Using noon avoids timezone-related date shifts.
 */
export function parseLocalDate(isoDateStr: string): Date {
    return new Date(`${isoDateStr}T12:00:00`);
}

/**
 * Format a Date to ISO date string (YYYY-MM-DD).
 */
export function toIsoDate(date: Date): string {
    return date.toISOString().split("T")[0];
}

/**
 * Get today's date as ISO string (YYYY-MM-DD).
 */
export function todayIso(): string {
    return toLocalIsoDate(new Date());
}

/**
 * Format a Date to local time string (HH:MM).
 */
export function toLocalTime(date: Date): string {
    const hours = String(date.getHours()).padStart(2, "0");
    const minutes = String(date.getMinutes()).padStart(2, "0");
    return `${hours}:${minutes}`;
}

/**
 * Format a Date to local ISO date string (YYYY-MM-DD) without timezone conversion.
 */
export function toLocalIsoDate(date: Date): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
}

/**
 * Get array of ISO date strings for the week containing the given date.
 * Week starts on Monday.
 */
export function getWeekDates(selectedDate: string): string[] {
    const start = parseLocalDate(selectedDate);
    const dow = start.getDay();
    const mondayOffset = dow === 0 ? -6 : 1 - dow;
    start.setDate(start.getDate() + mondayOffset);

    return Array.from({ length: 7 }, (_, index) => {
        const day = new Date(start);
        day.setDate(start.getDate() + index);
        return toLocalIsoDate(day);
    });
}

/**
 * Build a tel: href from a phone number.
 */
export function buildPhoneHref(rawPhone?: string): string | null {
    if (!rawPhone) {
        return null;
    }

    const trimmed = rawPhone.trim();
    if (!trimmed) {
        return null;
    }

    const normalized = trimmed.replace(/[^\d+]/g, "");
    return normalized ? `tel:${normalized}` : null;
}

/**
 * Build a Google Maps search URL from an address.
 */
export function buildGoogleMapsHref(rawAddress?: string): string | null {
    if (!rawAddress) {
        return null;
    }

    const trimmed = rawAddress.trim();
    if (!trimmed) {
        return null;
    }

    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(trimmed)}`;
}

/**
 * Build an Apple Maps URL from an address.
 */
export function buildAppleMapsHref(rawAddress?: string): string | null {
    if (!rawAddress) {
        return null;
    }

    const trimmed = rawAddress.trim();
    if (!trimmed) {
        return null;
    }

    return `https://maps.apple.com/?q=${encodeURIComponent(trimmed)}`;
}

/**
 * Sort items by distance from home, farthest first.
 */
export function orderByFarthestFromHome<T extends { lat: number; lng: number }>(
    items: T[],
    home: { lat: number; lng: number }
): T[] {
    return [...items].sort(
        (a, b) =>
            calculateMilesBetweenCoordinates(home, b) - calculateMilesBetweenCoordinates(home, a)
    );
}

/**
 * Build a Google Maps directions URL from home coordinates through a list of stops.
 */
export function buildGoogleMapsDirectionsFromCoordinatesHref(
    home: { lat: number; lng: number },
    stops: Array<{ lat: number; lng: number }>
): string | null {
    if (stops.length === 0) {
        return `https://www.google.com/maps/search/?api=1&query=${home.lat},${home.lng}`;
    }

    const destination = stops[stops.length - 1];
    const waypoints = stops.slice(0, -1).map((stop) => `${stop.lat},${stop.lng}`);
    const url = new URL("https://www.google.com/maps/dir/");
    url.searchParams.set("api", "1");
    url.searchParams.set("origin", `${home.lat},${home.lng}`);
    url.searchParams.set("destination", `${destination.lat},${destination.lng}`);
    if (waypoints.length > 0) {
        url.searchParams.set("waypoints", waypoints.join("|"));
    }
    url.searchParams.set("travelmode", "driving");
    return url.toString();
}

/**
 * Detect if the current device is running iOS.
 */
export function isIOS(): boolean {
    if (typeof navigator === "undefined") return false;
    return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

// =============================================================================
// Visit history
// =============================================================================

/** "Tue, Dec 30", with the year added when it isn't this year. */
export function formatVisitDate(date: string): string {
    const parsed = parseLocalDate(date);
    return format(parsed, parsed.getFullYear() === new Date().getFullYear() ? "EEE, MMM d" : "EEE, MMM d, yyyy");
}

/** "9:30 AM" */
export function formatVisitTime(startTime: string): string {
    return format(new Date(`2000-01-01T${startTime}`), "h:mm a");
}

/** Done, or its start time has passed. */
export function isPastVisit(visit: Appointment, now: Date = new Date()): boolean {
    return visit.status === "completed" || new Date(`${visit.date}T${visit.startTime}`) <= now;
}

export interface VisitSummary {
    last?: Appointment;
    next?: Appointment;
    /** Past visits, leaving out cancelled, no-show and on-hold ones. */
    count: number;
}

/** A patient's last and next visit. Unmarked past visits count as done. */
export function summarizeVisits(visits: Appointment[], now: Date = new Date()): VisitSummary {
    const summary: VisitSummary = { count: 0 };
    const startOf = (v: Appointment) => `${v.date}T${v.startTime}`;
    for (const visit of visits) {
        if (visit.status !== "scheduled" && visit.status !== "completed") continue;
        if (isPastVisit(visit, now)) {
            summary.count += 1;
            if (!summary.last || startOf(visit) > startOf(summary.last)) summary.last = visit;
        } else if (!summary.next || startOf(visit) < startOf(summary.next)) {
            summary.next = visit;
        }
    }
    return summary;
}
