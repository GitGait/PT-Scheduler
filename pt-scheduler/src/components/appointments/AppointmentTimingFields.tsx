import { Clock } from "lucide-react";
import { SLOT_MINUTES } from "../../utils/scheduling";

const DURATION_CHOICES = Array.from({ length: 16 }, (_, i) => (i + 1) * SLOT_MINUTES); // 15..240

interface AppointmentTimingFieldsProps {
    date: string;
    startTime: string;
    duration: number;
    onDateChange: (value: string) => void;
    onStartTimeChange: (value: string) => void;
    onDurationChange: (value: number) => void;
}

/** Date, start time and length of a visit, editable from the detail modal. */
export function AppointmentTimingFields({
    date,
    startTime,
    duration,
    onDateChange,
    onStartTimeChange,
    onDurationChange,
}: AppointmentTimingFieldsProps) {
    const choices = DURATION_CHOICES.includes(duration)
        ? DURATION_CHOICES
        : [...DURATION_CHOICES, duration].sort((a, b) => a - b);

    return (
        <div>
            <label className="flex items-center gap-2 text-sm font-medium text-[var(--color-text-secondary)] mb-2">
                <Clock className="w-4 h-4" />
                When
            </label>
            <div className="grid grid-cols-3 gap-2">
                <input
                    type="date"
                    aria-label="Date"
                    value={date}
                    onChange={(e) => onDateChange(e.target.value)}
                    className="col-span-3 sm:col-span-1 w-full input-google"
                />
                <input
                    type="time"
                    aria-label="Start time"
                    step={SLOT_MINUTES * 60}
                    value={startTime}
                    onChange={(e) => onStartTimeChange(e.target.value)}
                    className="col-span-2 sm:col-span-1 w-full input-google"
                />
                <select
                    aria-label="Duration"
                    value={duration}
                    onChange={(e) => onDurationChange(Number(e.target.value))}
                    className="w-full input-google"
                >
                    {choices.map((d) => (
                        <option key={d} value={d}>
                            {d} min
                        </option>
                    ))}
                </select>
            </div>
        </div>
    );
}
