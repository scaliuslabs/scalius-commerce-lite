import { Plus, X } from "lucide-react";
import { DATE_INPUT_LIMITS } from "@scalius/shared/line-date-input";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NumberInput } from "@/components/ui/number-input";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Field, FieldRow } from "~/components/ui/field";
import { formatDateTime, useMessages } from "~/i18n";
import { productLaterMessages } from "~/i18n/products-later";
import type { BuyerInputIssue, DateInputDraft } from "./buyer-inputs";

const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6];
/** 4 January 1970 was a Sunday. */
const weekdayName = (day: number) => formatDateTime(new Date(Date.UTC(1970, 0, 4 + day)), { weekday: "long", timeZone: "UTC" });

/** Which days and times a date input offers: how soon, how far ahead, the closed weekdays and the times of a day. */
export function DateInputFields({ value, onChange, errorFor }: {
  value: DateInputDraft;
  onChange: (patch: Partial<DateInputDraft>) => void;
  errorFor: (field: BuyerInputIssue["field"], index?: number) => string | null;
}) {
  const t = useMessages(productLaterMessages);
  const setTime = (index: number, patch: Partial<DateInputDraft["times"][number]>) =>
    onChange({ times: value.times.map((time, other) => (other === index ? { ...time, ...patch } : time)) });
  const weekdaysError = errorFor("weekdays");
  return (
    <div className="space-y-4">
      <Field id="buyer-input-notice" label={t("dateNotice")} help={t("dateNoticeHelp")} error={errorFor("notice") ?? undefined}>
        <div className="flex items-center gap-2">
          <NumberInput id="buyer-input-notice" integer className="w-28" value={value.noticeAmount} aria-invalid={Boolean(errorFor("notice")) || undefined} onValueChange={(noticeAmount) => onChange({ noticeAmount })} />
          <SearchableSelect
            value={value.noticeUnit}
            ariaLabel={t("dateNoticeUnit")}
            triggerClassName="w-36"
            options={[{ value: "days", label: t("dateUnitDays") }, { value: "hours", label: t("dateUnitHours") }]}
            onValueChange={(unit) => onChange({ noticeUnit: unit === "hours" ? "hours" : "days" })}
          />
        </div>
      </Field>
      <FieldRow>
        <Field id="buyer-input-maxDays" label={t("dateLatest")} help={t("dateLatestHelp")} error={errorFor("maxDays") ?? undefined}>
          <NumberInput id="buyer-input-maxDays" integer suffix={t("dateUnitDays")} value={value.maxDays} aria-invalid={Boolean(errorFor("maxDays")) || undefined} onValueChange={(maxDays) => onChange({ maxDays })} />
        </Field>
      </FieldRow>
      <fieldset className="space-y-2" id="buyer-input-weekdays" tabIndex={-1}>
        <legend className="text-body font-medium">{t("dateClosed")}</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-2">
          {WEEKDAYS.map((day) => (
            <div key={day} className="flex items-center gap-2">
              <Checkbox
                id={`buyer-input-weekday-${day}`}
                checked={value.closedWeekdays.includes(day)}
                onCheckedChange={(checked) => onChange({ closedWeekdays: checked === true ? [...value.closedWeekdays, day] : value.closedWeekdays.filter((other) => other !== day) })}
              />
              <Label htmlFor={`buyer-input-weekday-${day}`}>{weekdayName(day)}</Label>
            </div>
          ))}
        </div>
        {weekdaysError ? <p className="text-body text-destructive">{weekdaysError}</p> : null}
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="text-body font-medium">{t("dateTimes")}</legend>
        <p className="text-body text-muted-foreground">{t("dateTimesHelp")}</p>
        <ul className="space-y-2">
          {value.times.map((time, index) => {
            const error = errorFor("time", index);
            return (
              <li key={index} className="space-y-1">
                <div className="flex items-center gap-2">
                  <Input id={`buyer-input-time-${index}`} type="time" className="w-36" value={time.from} aria-label={t("dateTimeFrom", { number: index + 1 })} aria-invalid={Boolean(error) || undefined} onChange={(event) => setTime(index, { from: event.target.value })} />
                  <span aria-hidden="true">–</span>
                  <Input type="time" className="w-36" value={time.to} aria-label={t("dateTimeTo", { number: index + 1 })} aria-invalid={Boolean(error) || undefined} onChange={(event) => setTime(index, { to: event.target.value })} />
                  <Button type="button" variant="ghost" size="icon" className="shrink-0" aria-label={t("dateTimeRemove", { number: index + 1 })} onClick={() => onChange({ times: value.times.filter((_, other) => other !== index) })}>
                    <X className="size-4" />
                  </Button>
                </div>
                {error ? <p className="text-body text-destructive">{error}</p> : null}
              </li>
            );
          })}
        </ul>
        <Button type="button" variant="ghost" size="sm" disabled={value.times.length >= DATE_INPUT_LIMITS.times} onClick={() => onChange({ times: [...value.times, { from: "", to: "" }] })}>
          <Plus className="size-4" />
          {t("dateTimeAdd")}
        </Button>
      </fieldset>
    </div>
  );
}
