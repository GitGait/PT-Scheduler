import { X } from "lucide-react";

interface PlacementBannerProps {
    mode: "move" | "copy";
    name: string;
    onCancel: () => void;
}

/** Shown while a visit is waiting to be placed; Cancel leaves it where it was. */
export function PlacementBanner({ mode, name, onCancel }: PlacementBannerProps) {
    const isMove = mode === "move";
    return (
        <div
            className={`flex items-center gap-2 px-4 py-1.5 border-b border-[var(--color-border)] ${
                isMove ? "bg-[var(--color-primary-light)]" : "bg-teal-50 dark:bg-teal-950"
            }`}
        >
            <p
                className={`flex-1 min-w-0 text-sm ${
                    isMove ? "text-[var(--color-primary)]" : "text-teal-700 dark:text-teal-300"
                }`}
            >
                {isMove ? "Moving" : "Copying"} {name}. Tap a time slot to place {isMove ? "it" : "the copy"}
                {" "}(any week).
            </p>
            <button
                type="button"
                onClick={onCancel}
                className="flex-shrink-0 flex items-center gap-1 px-3 h-8 rounded-full border border-[var(--color-border)] bg-[var(--color-surface)] text-xs font-medium text-[var(--color-text-primary)] active:bg-[var(--color-surface-hover)]"
            >
                <X className="w-3.5 h-3.5" />
                Cancel
            </button>
        </div>
    );
}
