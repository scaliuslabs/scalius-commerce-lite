// Settings → Taxes, "Try it": the sample order's form and its answer.
import { useEffect, useRef, useState } from "react";
import { getStoreRegion } from "~/lib/store-time-zone";
import { useQuery } from "@tanstack/react-query";
import { postApiV1AdminTaxesPreview } from "@scalius/api-client/sdk";
import { fromMinor } from "@scalius/shared/money";
import { cn } from "@scalius/shared/utils";
import { EMPTY_LOCATION, LocationPicker, type LocationValue } from "~/components/admin/location/LocationPicker";
import { Button } from "~/components/ui/button";
import { DialogContent, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Field, FieldRow } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { NumberTextInput } from "~/components/ui/number-input";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { useCurrency } from "~/hooks/use-currency";
import { useMessages } from "~/i18n";
import { taxesMessages } from "~/i18n/settings-taxes";
import { apiData } from "~/lib/api";
import { addressRulesQueryOptions } from "~/lib/api-query-options/address-rules";
import type { TaxConfigurationPayload } from "~/lib/api-query-options/taxes";
import { useCommand } from "~/lib/use-command";
import { SettingsField } from "../settings/SettingsPage";
import { basisPointsToPercent } from "./tax-form";
import { NONE, useCountryOptions, useGroupName } from "./tax-shared";
import { TRY_IT_FIELDS, tryItKey, tryItProblems, type TryItField, type TryItInputs } from "./tax-try-it";

const TRY_IT_IDS: Record<TryItField, string> = {
  price: "tax-try-price",
  delivery: "tax-try-delivery",
  city: "tax-try-city",
  zone: "tax-try-zone",
};

type TaxPreview = Awaited<ReturnType<typeof requestTaxPreview>>;

function requestTaxPreview(inputs: TryItInputs) {
  const bd = inputs.country === "BD";
  return apiData(postApiV1AdminTaxesPreview({
    body: {
      amount: Number(inputs.price),
      quantity: 1,
      shippingAmount: Number(inputs.delivery || "0"),
      discountAmount: 0,
      taxClassId: inputs.group === NONE ? null : inputs.group,
      countryCode: inputs.country,
      ...(bd
        ? { city: inputs.city, zone: inputs.zone, area: inputs.area || null }
        : { adminArea: inputs.adminArea || null, postalCode: inputs.postalCode.trim() || null }),
    },
  }));
}

/**
 * Runs the saved setup on a sample order at an address; the server does the
 * math. Calculate says what is missing beside the field instead of greying
 * out; a result belongs to the inputs it was calculated with (an edit marks
 * it out of date) and only the latest request's answer is shown.
 */
export function TaxTryItDialog({ config, open }: {
  config: TaxConfigurationPayload;
  open: boolean;
  /** Its frame hears Escape; this is for whoever stands in for it (`lib/lazy`). */
  onOpenChange: (open: boolean) => void;
}) {
  const t = useMessages(taxesMessages);
  const groupName = useGroupName();
  const countries = config.regions.filter((region) => region.kind === "country").map((region) => region.countryCode);
  const [country, setCountry] = useState(countries.includes(getStoreRegion()) ? getStoreRegion() : countries[0] ?? getStoreRegion());
  const [price, setPrice] = useState("1000");
  const [delivery, setDelivery] = useState("0");
  const [group, setGroup] = useState(NONE);
  const [location, setLocation] = useState<LocationValue>(EMPTY_LOCATION);
  const [adminArea, setAdminArea] = useState("");
  const [postalCode, setPostalCode] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [left, setLeft] = useState<ReadonlySet<TryItField>>(new Set());
  // The latest answer, with the inputs it answers; an older request's answer is dropped.
  const [answer, setAnswer] = useState<{ key: string; result: TaxPreview } | { key: string; failed: true } | null>(null);
  const latestRequest = useRef(0);
  const rules = useQuery({ ...addressRulesQueryOptions(country), enabled: country !== "BD" });
  const countryOptions = useCountryOptions();
  const inputs: TryItInputs = {
    price,
    delivery,
    group,
    country,
    city: location.city?.id ?? "",
    zone: location.zone?.id ?? "",
    area: location.area?.id ?? "",
    adminArea,
    postalCode,
  };
  const bd = country === "BD";
  const problems = tryItProblems(inputs);
  const key = tryItKey(inputs);
  const shownProblem = (field: TryItField) => (attempted || left.has(field) ? problems[field] : undefined);
  const leave = (field: TryItField) => setLeft((current) => (current.has(field) ? current : new Set([...current, field])));
  const preview = useCommand({
    // Every preview runs; only the latest one's answer is shown.
    subject: ({ request }) => String(request),
    mutationFn: ({ inputs: sample }: { inputs: TryItInputs; key: string; request: number }) => requestTaxPreview(sample),
    onSuccess: (result, sent) => {
      if (sent.request === latestRequest.current) setAnswer({ key: sent.key, result });
    },
    onError: (_error, sent) => {
      if (sent.request === latestRequest.current) setAnswer({ key: sent.key, failed: true });
    },
  });
  const calculate = () => {
    const first = TRY_IT_FIELDS.find((field) => problems[field]);
    if (first) {
      setAttempted(true);
      // Fields are checked in order: the first one wrong takes the focus (DESIGN F8).
      requestAnimationFrame(() => document.getElementById(TRY_IT_IDS[first])?.focus());
      return;
    }
    latestRequest.current += 1;
    preview.mutate({ inputs, key, request: latestRequest.current });
  };
  // Closing drops the answer and what was marked; the sample order stays for the next time.
  const { reset } = preview;
  useEffect(() => {
    if (open) return;
    latestRequest.current += 1;
    reset();
    setAnswer(null);
    setAttempted(false);
    setLeft(new Set());
  }, [open, reset]);
  const stale = answer !== null && answer.key !== key;
  const result = answer && "result" in answer ? answer.result : null;
  const areas = rules.data?.adminAreas ?? [];
  const { fmt } = useCurrency();
  return (
    <DialogContent className="sm:max-w-160">
      <DialogHeader>
        <DialogTitle>{t("tryIt")}</DialogTitle>
      </DialogHeader>
      <div className="space-y-4">
        <FieldRow>
          <Field id={TRY_IT_IDS.price} label={t("price")} error={shownProblem("price") ? t(shownProblem("price")!) : undefined} onBlur={() => leave("price")}>
            <NumberTextInput id={TRY_IT_IDS.price} value={price} onValueChange={setPrice} />
          </Field>
          <Field id={TRY_IT_IDS.delivery} label={t("deliveryCharge")} error={shownProblem("delivery") ? t(shownProblem("delivery")!) : undefined} onBlur={() => leave("delivery")}>
            <NumberTextInput id={TRY_IT_IDS.delivery} value={delivery} onValueChange={setDelivery} />
          </Field>
        </FieldRow>
        <SettingsField id="tax-try-group" label={t("rateGroup")}>
          <SearchableSelect
            id="tax-try-group"
            value={group}
            onValueChange={setGroup}
            options={[{ value: NONE, label: t("useDefault") }, ...config.classes.map((item) => ({ value: item.id, label: groupName(item) }))]}
            ariaLabel={t("rateGroup")}
            triggerClassName="w-full"
          />
        </SettingsField>
        <SettingsField id="tax-try-country" label={t("country")}>
          <SearchableSelect
            id="tax-try-country"
            value={country}
            onValueChange={(value) => {
              setCountry(value);
              setAdminArea("");
            }}
            options={countryOptions}
            searchPlaceholder={t("countrySearch")}
            emptyMessage={t("noMatches")}
            ariaLabel={t("country")}
            triggerClassName="w-full"
          />
        </SettingsField>
        {bd ? (
          <div className="space-y-2">
            {/* Why a Bangladesh sample needs a place before it calculates, said up front (DESIGN C5). */}
            <p className="text-body text-muted-foreground">{t("tryItBdPlaceHelp")}</p>
            <LocationPicker
              className="sm:grid-cols-3"
              ids={{ city: TRY_IT_IDS.city, zone: TRY_IT_IDS.zone, area: "tax-try-area" }}
              required={{ city: true, zone: true }}
              errors={{
                city: shownProblem("city") ? t(shownProblem("city")!) : undefined,
                zone: shownProblem("zone") ? t(shownProblem("zone")!) : undefined,
              }}
              value={location}
              onChange={setLocation}
            />
          </div>
        ) : (
          <FieldRow>
            {areas.length > 0 ? (
              <SettingsField id="tax-try-admin-area" label={t("adminArea")}>
                <SearchableSelect
                  id="tax-try-admin-area"
                  value={adminArea || NONE}
                  onValueChange={(value) => setAdminArea(value === NONE ? "" : value)}
                  options={[{ value: NONE, label: t("none") }, ...areas.map((entry) => ({ value: entry.code, label: entry.name, keywords: [entry.code] }))]}
                  ariaLabel={t("adminArea")}
                  triggerClassName="w-full"
                />
              </SettingsField>
            ) : null}
            <SettingsField id="tax-try-postal" label={t("postalCode")}>
              <Input id="tax-try-postal" maxLength={40} value={postalCode} onChange={(event) => setPostalCode(event.target.value)} />
            </SettingsField>
          </FieldRow>
        )}
        <Button type="button" loading={preview.isPending} onClick={calculate}>
          {t("calculate")}
        </Button>
        {answer && "failed" in answer && !stale ? <p role="alert" className="text-body text-destructive">{t("tryFailed")}</p> : null}
        {result && stale ? (
          <p role="status" className="text-body text-muted-foreground">{t("tryItStale")}</p>
        ) : null}
        {result && !config.settings.enabled ? <p className="text-body text-muted-foreground">{t("tryItTaxOff")}</p> : null}
        {result ? (
          <dl
            className={cn("space-y-2 border-t border-border pt-4 text-body", stale && "text-muted-foreground opacity-60")}
            aria-live="polite"
            data-stale={stale || undefined}
            aria-label={stale ? t("tryItStaleLabel") : undefined}
          >
            {result.components.map((component, index) => (
              <div key={`${component.name}:${index}`} className="flex justify-between gap-4 text-muted-foreground">
                <dt>{component.name} · {basisPointsToPercent(component.rateBps)}%</dt>
                <dd>{fmt(component.amountMinor / 10 ** result.decimalPlaces)}</dd>
              </div>
            ))}
            {result.components.length === 0 ? <p className="text-muted-foreground">{t("noMatchingRate")}</p> : null}
            <div className="flex justify-between gap-4 font-medium">
              <dt>{result.displayLabel}</dt>
              <dd>{fmt(fromMinor(result.taxMinor, result.decimalPlaces))}</dd>
            </div>
            <div className="flex justify-between gap-4 font-medium">
              <dt>{t("total")}</dt>
              <dd>{fmt(fromMinor(result.totalMinor, result.decimalPlaces))}</dd>
            </div>
            {result.pricesIncludeTax ? <p className="text-muted-foreground">{t("includedInPrice")}</p> : null}
          </dl>
        ) : null}
      </div>
    </DialogContent>
  );
}
