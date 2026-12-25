import * as React from "react";

import { useMessages } from "~/i18n";
import { formMessages } from "~/i18n/forms";
import { storeInstant, storeWallTime } from "~/lib/store-wall-time";
import { DateInput } from "./date-input";
import { useFieldControl } from "./field-context";
import { Input } from "./input";

type DateTimeInputProps = {
  /** A time on the store's clock, "2026-10-07T09:00"; a day without its time yet is "2026-10-07T"; "" for none. */
  value: string;
  onValueChange: (value: string) => void;
  /** What the time is for: names both controls. */
  label: string;
  /** The earliest day that can be picked, as "2026-10-07". */
  min?: string;
  /** Shows and takes seconds. */
  seconds?: boolean;
  id?: string;
  disabled?: boolean;
  "aria-invalid"?: boolean | "true" | "false";
  "aria-describedby"?: string;
};

/** A day and a time of day on the store's clock. Clearing the day clears both. */
export function DateTimeInput(fieldProps: DateTimeInputProps) {
  const { value, onValueChange, label, min, seconds = false, id, disabled = false, ...aria } = useFieldControl(fieldProps);
  const t = useMessages(formMessages);
  const [day = "", time = ""] = value.split("T");
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center gap-2">
      <DateInput
        {...aria}
        id={id}
        className="w-auto min-w-36 flex-1"
        aria-label={t("dateOf", { field: label })}
        value={day}
        min={min}
        disabled={disabled}
        onValueChange={(next) => onValueChange(next ? `${next}T${time}` : "")}
      />
      <Input
        {...aria}
        id={id ? `${id}-time` : undefined}
        type="time"
        step={seconds ? 1 : undefined}
        className="w-auto min-w-28 flex-1"
        aria-label={t("timeOf", { field: label })}
        disabled={disabled || !day}
        value={seconds ? time : time.slice(0, 5)}
        onChange={(event) => onValueChange(`${day}T${event.target.value}`)}
      />
    </div>
  );
}

/** The instant a draft names; a day without a time starts at midnight. */
const instantOf = (wall: string) => storeInstant(wall.endsWith("T") ? `${wall}00:00` : wall);

/** `DateTimeInput` for a form that keeps the instant itself. */
export function StoreInstantInput({ value, onValueChange, ...props }: Omit<DateTimeInputProps, "value" | "onValueChange"> & {
  value: Date | null;
  onValueChange: (value: Date | null) => void;
}) {
  const saved = storeWallTime(value);
  // A half-typed time stays as typed while it names the form's value.
  const [typed, setTyped] = React.useState(saved);
  return (
    <DateTimeInput
      {...props}
      value={(instantOf(typed)?.getTime() ?? null) === (value?.getTime() ?? null) ? typed : saved}
      onValueChange={(next) => {
        setTyped(next);
        onValueChange(instantOf(next));
      }}
    />
  );
}
