import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Appointment, Patient } from "../types";
import { geocodeAddress } from "../api/geocode";
import { ApiError } from "../utils/apiError";
import { getDistanceMatrix } from "../api/distance";
import {
    getHomeBase,
    calculateMilesBetweenCoordinates,
    estimateDriveMinutes,
} from "../utils/scheduling";
import { isPersonalEvent } from "../utils/personalEventColors";

export interface LegInfo {
    miles: number | null;
    minutes: number | null;
    fromHome: boolean;
    isRealDistance: boolean;
}

const GEOCODE_RETRY_BASE_MS = 15_000;
const GEOCODE_RETRY_MAX_MS = 5 * 60_000;

/** Cancelled visits aren't driven to, so they don't count toward the route. */
function isDriveStop(appointment: Appointment): boolean {
    return appointment.status !== "cancelled";
}

interface LocationDataResult {
    homeCoordinates: { lat: number; lng: number } | null;
    resolvedPatientCoordinates: Record<string, { lat: number; lng: number }>;
    getPatientCoordinates: (patientId: string) => { lat: number; lng: number } | null;
    resolvePatientCoordinatesForRouting: (patientId: string) => Promise<{ lat: number; lng: number } | null>;
    legInfoByAppointmentId: Record<string, LegInfo>;
    selectedDayEstimatedDriveMinutes: number;
    drivingDistances: Record<string, { miles: number; minutes: number }>;
    distanceError: string | null;
    retryDistanceFetch: () => void;
}

export function useLocationData(
    appointments: Appointment[],
    patientById: Map<string, Patient>,
    appointmentsByDay: Record<string, Appointment[]>,
    selectedDayAppointments: Appointment[],
    selectedDate: string,
): LocationDataResult {
    const [homeCoordinates, setHomeCoordinates] = useState<{ lat: number; lng: number } | null>(() => {
        const homeBase = getHomeBase();
        return homeBase.lat !== 0 && homeBase.lng !== 0 ? { lat: homeBase.lat, lng: homeBase.lng } : null;
    });
    const [resolvedPatientCoordinates, setResolvedPatientCoordinates] = useState<
        Record<string, { lat: number; lng: number }>
    >({});
    const patientGeocodeInFlightRef = useRef(new Set<string>());
    // Lookups that failed. "Address not found" isn't retried until the address
    // is edited; anything else (signal, sign-in) is retried with a growing wait.
    const failedGeocodesRef = useRef(new Map<string, { address: string; notFound: boolean }>());
    const geocodeRetryRef = useRef<{ timer?: ReturnType<typeof setTimeout>; attempts: number }>({ attempts: 0 });
    const [geocodeRetryTick, setGeocodeRetryTick] = useState(0);

    // Driving distances from Google Distance Matrix API (real road distances)
    const [drivingDistances, setDrivingDistances] = useState<
        Record<string, { miles: number; minutes: number }>
    >({});
    const [distanceError, setDistanceError] = useState<string | null>(null);
    const [distanceRetryCount, setDistanceRetryCount] = useState(0);

    useEffect(() => {
        let cancelled = false;

        const loadHomeCoordinates = async () => {
            const homeBase = getHomeBase();

            // If we already have valid coordinates from config, use them
            if (homeBase.lat !== 0 && homeBase.lng !== 0) {
                if (!cancelled) {
                    setHomeCoordinates({ lat: homeBase.lat, lng: homeBase.lng });
                }
                return;
            }

            // Otherwise try to geocode the address
            if (!homeBase.address) {
                return;
            }

            try {
                const geocoded = await geocodeAddress(homeBase.address);
                if (!cancelled) {
                    const hasValidCoordinates =
                        Number.isFinite(geocoded.lat) && Number.isFinite(geocoded.lng);
                    if (hasValidCoordinates) {
                        setHomeCoordinates({ lat: geocoded.lat, lng: geocoded.lng });
                    }
                }
            } catch {
                // Keep existing coordinates if geocoding fails
            }
        };

        void loadHomeCoordinates();
        return () => {
            cancelled = true;
        };
    }, []);

    useEffect(() => {
        const retry = geocodeRetryRef.current;
        return () => clearTimeout(retry.timer);
    }, []);

    useEffect(() => {
        const alreadyFailed = (key: string, address: string) =>
            failedGeocodesRef.current.get(key)?.address === address;
        const recordFailure = (key: string, address: string, err: unknown) => {
            failedGeocodesRef.current.set(key, {
                address,
                notFound: err instanceof ApiError && err.status === 404,
            });
        };
        const patientsNeedingCoordinates: Patient[] = [];
        const personalEventsNeedingCoordinates: Appointment[] = [];

        for (const appointment of appointments) {
            // Personal events with addresses: geocode using appointment.id as key
            if (isPersonalEvent(appointment)) {
                if (appointment.address?.trim() && !resolvedPatientCoordinates[appointment.id] && !patientGeocodeInFlightRef.current.has(appointment.id) && !alreadyFailed(appointment.id, appointment.address)) {
                    personalEventsNeedingCoordinates.push(appointment);
                }
                continue;
            }

            const patient = patientById.get(appointment.patientId);
            if (!patient?.address?.trim()) {
                continue;
            }
            // Note: we no longer short-circuit on patient.lat/lng because per
            // Google Maps Platform ToS §3.2.3(b) we cannot persist Geocoding
            // Content indefinitely on the Patient record. All lookups now go
            // through the geocodeAddress wrapper which enforces a 30-day TTL.
            if (resolvedPatientCoordinates[patient.id]) {
                continue;
            }
            if (patientGeocodeInFlightRef.current.has(patient.id) || alreadyFailed(patient.id, patient.address)) {
                continue;
            }
            patientsNeedingCoordinates.push(patient);
        }

        if (patientsNeedingCoordinates.length === 0 && personalEventsNeedingCoordinates.length === 0) {
            return;
        }

        const geocodeAll = async () => {
            const updates: Record<string, { lat: number; lng: number }> = {};

            for (const patient of patientsNeedingCoordinates) {
                patientGeocodeInFlightRef.current.add(patient.id);
            }
            for (const apt of personalEventsNeedingCoordinates) {
                patientGeocodeInFlightRef.current.add(apt.id);
            }

            try {
                await Promise.all([
                    ...patientsNeedingCoordinates.map(async (patient) => {
                        try {
                            const geocoded = await geocodeAddress(patient.address);
                            updates[patient.id] = { lat: geocoded.lat, lng: geocoded.lng };
                            // Intentionally NOT persisting lat/lng onto the Patient
                            // record. The geocodeAddress wrapper backs onto a 30-day
                            // TTL cache (per Maps Platform ToS §3.2.3(b)), so repeat
                            // lookups are cheap within that window and re-resolve
                            // automatically afterward.
                        } catch (err) {
                            recordFailure(patient.id, patient.address, err);
                        }
                    }),
                    ...personalEventsNeedingCoordinates.map(async (apt) => {
                        try {
                            const geocoded = await geocodeAddress(apt.address!);
                            updates[apt.id] = { lat: geocoded.lat, lng: geocoded.lng };
                        } catch (err) {
                            recordFailure(apt.id, apt.address!, err);
                        }
                    }),
                ]);
            } finally {
                for (const patient of patientsNeedingCoordinates) {
                    patientGeocodeInFlightRef.current.delete(patient.id);
                }
                for (const apt of personalEventsNeedingCoordinates) {
                    patientGeocodeInFlightRef.current.delete(apt.id);
                }
            }

            // Keep results even if the visits reloaded meanwhile: that newer
            // run skipped these lookups because they were already in flight.
            if (Object.keys(updates).length > 0) {
                setResolvedPatientCoordinates((current) => ({ ...current, ...updates }));
            }

            const failed = failedGeocodesRef.current;
            const retry = geocodeRetryRef.current;
            if ([...failed.values()].some((f) => !f.notFound)) {
                const delay = Math.min(GEOCODE_RETRY_BASE_MS * 2 ** retry.attempts, GEOCODE_RETRY_MAX_MS);
                retry.attempts += 1;
                clearTimeout(retry.timer);
                retry.timer = setTimeout(() => {
                    for (const [key, f] of failed) {
                        if (!f.notFound) failed.delete(key);
                    }
                    setGeocodeRetryTick((tick) => tick + 1);
                }, delay);
            } else {
                retry.attempts = 0;
            }
        };

        void geocodeAll();
    }, [appointments, patientById, resolvedPatientCoordinates, geocodeRetryTick]);

    // Memoized signature of just the selected day's appointments + their resolved
    // coordinates, rounded to 4 decimals to match makeCoordKey. Gates the fetch
    // effect so unrelated re-renders (other days' geocodes, map identity churn)
    // don't retrigger Distance Matrix calls.
    const selectedDaySignature = useMemo(() => {
        const dayAppts = (appointmentsByDay[selectedDate] ?? []).filter(isDriveStop);
        return dayAppts
            .map((apt) => {
                let coords: { lat: number; lng: number } | null = null;
                if (isPersonalEvent(apt)) {
                    coords = resolvedPatientCoordinates[apt.id] ?? null;
                } else {
                    const patient = patientById.get(apt.patientId);
                    if (patient?.lat !== undefined && patient?.lng !== undefined) {
                        coords = { lat: patient.lat, lng: patient.lng };
                    } else {
                        coords = resolvedPatientCoordinates[apt.patientId] ?? null;
                    }
                }
                return coords
                    ? `${apt.id}:${coords.lat.toFixed(4)},${coords.lng.toFixed(4)}`
                    : `${apt.id}:none`;
            })
            .join("|");
    }, [appointmentsByDay, selectedDate, patientById, resolvedPatientCoordinates]);

    // Fetch real driving distances from Google Distance Matrix API.
    // Scoped to selectedDate only. Per Google Maps Platform ToS §3.2.3(b),
    // Distance Matrix distance/duration values may NOT be persistently cached,
    // so this hook fetches fresh from the API on every distinct route signature
    // and holds results only in React state for the lifetime of the current view.
    useEffect(() => {
        const abortController = new AbortController();

        const fetchDrivingDistances = async () => {
            setDistanceError(null);
            const allUpdates: Record<string, { miles: number; minutes: number }> = {};
            let lastError: string | null = null;

            const dayAppointments = (appointmentsByDay[selectedDate] ?? []).filter(isDriveStop);
            if (dayAppointments.length === 0) return;

            // Build locations array: optionally home + all appointments with coordinates
            const locations: Array<{ id: string; lat: number; lng: number }> = [];

            if (homeCoordinates) {
                locations.push({
                    id: `home-${selectedDate}`,
                    lat: homeCoordinates.lat,
                    lng: homeCoordinates.lng,
                });
            }

            for (const apt of dayAppointments) {
                let coords: { lat: number; lng: number } | null = null;

                if (isPersonalEvent(apt)) {
                    coords = resolvedPatientCoordinates[apt.id] ?? null;
                } else if (resolvedPatientCoordinates[apt.patientId]) {
                    coords = resolvedPatientCoordinates[apt.patientId];
                }

                if (coords) {
                    locations.push({ id: apt.id, lat: coords.lat, lng: coords.lng });
                }
            }

            // Need at least 2 locations to calculate distances
            if (locations.length < 2) return;

            try {
                const result = await getDistanceMatrix(locations, abortController.signal);

                if (abortController.signal.aborted) return;

                for (const dist of result.distances) {
                    allUpdates[dist.destinationId] = {
                        miles: dist.distanceMiles,
                        minutes: dist.durationMinutes,
                    };
                }

                if (result.distances.length === 0) {
                    console.warn(
                        '[DistanceMatrix] API returned 0 distances for',
                        locations.length,
                        'locations on',
                        selectedDate,
                    );
                }
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                console.error(
                    `[DistanceMatrix] Failed for ${selectedDate} (${locations.length} locations):`,
                    message,
                );
                lastError = message;
            }

            if (abortController.signal.aborted) return;

            if (Object.keys(allUpdates).length > 0) {
                setDrivingDistances((prev) => ({ ...prev, ...allUpdates }));
            }

            if (lastError) {
                setDistanceError(lastError);
            }
        };

        // Debounce the fetch to avoid rapid re-fetching
        const timeoutId = setTimeout(() => {
            void fetchDrivingDistances();
        }, 500);

        return () => {
            clearTimeout(timeoutId);
            abortController.abort();
        };
        // Deps intentionally exclude appointmentsByDay, patientById, and
        // resolvedPatientCoordinates: their contribution is captured by
        // selectedDaySignature. Direct deps would retrigger on unrelated churn.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selectedDaySignature, homeCoordinates, distanceRetryCount]);

    const getPatientCoordinates = (patientId: string): { lat: number; lng: number } | null => {
        const patient = patientById.get(patientId);
        if (!patient) {
            return null;
        }
        // Per Maps Platform ToS §3.2.3(b), we no longer read lat/lng from the
        // Patient record (it was stored there indefinitely, which isn't
        // compliant). All coordinate lookups now go through resolvedPatientCoordinates,
        // which is populated on-demand from the geocodeAddress wrapper's
        // 30-day TTL cache.
        return resolvedPatientCoordinates[patientId] ?? null;
    };

    const resolvePatientCoordinatesForRouting = useCallback(
        async (patientId: string): Promise<{ lat: number; lng: number } | null> => {
            const existing = getPatientCoordinates(patientId);
            if (existing) {
                return existing;
            }

            const patient = patientById.get(patientId);
            const address = patient?.address?.trim();
            if (!address) {
                return null;
            }

            try {
                const geocoded = await geocodeAddress(address);
                if (!Number.isFinite(geocoded.lat) || !Number.isFinite(geocoded.lng)) {
                    return null;
                }

                const coords = { lat: geocoded.lat, lng: geocoded.lng };
                setResolvedPatientCoordinates((current) => ({
                    ...current,
                    [patientId]: coords,
                }));
                return coords;
            } catch {
                return null;
            }
        },
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [patientById, resolvedPatientCoordinates]
    );

    const legInfoByAppointmentId = useMemo(() => {
        const infoById: Record<
            string,
            { miles: number | null; minutes: number | null; fromHome: boolean; isRealDistance: boolean }
        > = {};

        for (const date of Object.keys(appointmentsByDay)) {
            const dayAppointments = appointmentsByDay[date];
            let previousCoords: { lat: number; lng: number } | null = homeCoordinates;
            let homeLegAssigned = false;

            for (let index = 0; index < dayAppointments.length; index += 1) {
                const appointment = dayAppointments[index];
                if (!isDriveStop(appointment)) {
                    infoById[appointment.id] = {
                        miles: null,
                        minutes: null,
                        fromHome: false,
                        isRealDistance: false,
                    };
                    continue;
                }
                const currentCoords = isPersonalEvent(appointment)
                    ? (resolvedPatientCoordinates[appointment.id] ?? null)
                    : getPatientCoordinates(appointment.patientId);

                // The home leg is the first appointment in this day's chain that actually
                // has resolved coordinates — only meaningful when a home base is configured.
                const legIsFromHome =
                    !homeLegAssigned && homeCoordinates !== null && currentCoords !== null;

                // Check if we have real driving distance from the API.
                // NOTE: drivingDistances is scoped to selectedDate only — the
                // fetch effect only populates legs for the currently-visible
                // day. Week-view rows for other days intentionally fall through
                // to straight-line estimates below; clicking a day warms the
                // cache for that day on its next visit.
                const realDistance = drivingDistances[appointment.id];
                if (realDistance) {
                    infoById[appointment.id] = {
                        miles: realDistance.miles,
                        minutes: realDistance.minutes,
                        fromHome: legIsFromHome,
                        isRealDistance: true,
                    };
                    if (legIsFromHome) homeLegAssigned = true;
                    if (currentCoords) {
                        previousCoords = currentCoords;
                    }
                    continue;
                }

                // Fall back to straight-line distance
                if (!currentCoords) {
                    infoById[appointment.id] = {
                        miles: null,
                        minutes: null,
                        fromHome: false,
                        isRealDistance: false,
                    };
                    continue;
                }

                if (!previousCoords) {
                    infoById[appointment.id] = {
                        miles: null,
                        minutes: null,
                        fromHome: false,
                        isRealDistance: false,
                    };
                    previousCoords = currentCoords;
                    continue;
                }

                const legMiles = calculateMilesBetweenCoordinates(previousCoords, currentCoords);
                const roundedMiles = Math.round(legMiles * 10) / 10;
                infoById[appointment.id] = {
                    miles: roundedMiles,
                    minutes: estimateDriveMinutes(roundedMiles),
                    fromHome: legIsFromHome,
                    isRealDistance: false,
                };
                if (legIsFromHome) homeLegAssigned = true;
                previousCoords = currentCoords;
            }
        }

        return infoById;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [appointmentsByDay, homeCoordinates, patientById, resolvedPatientCoordinates, drivingDistances]);

    const selectedDayEstimatedDriveMinutes = useMemo(() => {
        return selectedDayAppointments.reduce((total, appointment) => {
            const driveMinutes = legInfoByAppointmentId[appointment.id]?.minutes;
            return total + (driveMinutes ?? 0);
        }, 0);
    }, [selectedDayAppointments, legInfoByAppointmentId]);

    const retryDistanceFetch = useCallback(() => {
        setDrivingDistances({});
        setDistanceError(null);
        setDistanceRetryCount(c => c + 1);
    }, []);

    return {
        homeCoordinates,
        resolvedPatientCoordinates,
        getPatientCoordinates,
        resolvePatientCoordinatesForRouting,
        legInfoByAppointmentId,
        selectedDayEstimatedDriveMinutes,
        drivingDistances,
        distanceError,
        retryDistanceFetch,
    };
}
