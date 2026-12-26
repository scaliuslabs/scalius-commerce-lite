// The three facts customs asks about a SKU (loaded when "Shipping abroad" is opened).
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { CUSTOMS_DESCRIPTION_MAX, customsCodeDigits, NO_SKU_CUSTOMS, type SkuCustoms } from "@scalius/shared/sku-customs";
import { Field, FieldRow } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { useMessages } from "~/i18n";
import { skuCustomsMessages } from "~/i18n/sku-customs";
import { addressCountriesQueryOptions } from "~/lib/api-query-options/address-rules";
import { countryName } from "~/lib/country-name";
import type { CustomsDraft } from "./ShippingAbroad";

const NOT_SET = "none";

export function CustomsFields({ customs, onChange, error, inset = false }: {
  customs: CustomsDraft;
  onChange: (customs: SkuCustoms | null) => void;
  error?: string;
  inset?: boolean;
}) {
  const t = useMessages(skuCustomsMessages);
  const facts: SkuCustoms = { ...NO_SKU_CUSTOMS, ...customs };
  const countries = useQuery(addressCountriesQueryOptions());
  const countryOptions = useMemo(
    () => [
      { value: NOT_SET, label: t("notSet") },
      ...[...new Set([...(countries.data ?? []), ...(facts.originCountry ? [facts.originCountry] : [])])]
        .map((code) => ({ value: code, label: countryName(code), keywords: [code] }))
        .sort((left, right) => left.label.localeCompare(right.label)),
    ],
    [countries.data, facts.originCountry, t],
  );
  const set = (patch: Partial<SkuCustoms>) => {
    const next = { ...facts, ...patch };
    onChange(Object.values(next).every((value) => value === null) ? null : next);
  };
  return (
    <FieldRow inset={inset}>
      <Field label={t("code")} help={t("codeHelp")} error={error}>
        <Input value={facts.code ?? ""} inputMode="numeric" autoComplete="off" onChange={(event) => set({ code: customsCodeDigits(event.target.value) || null })} />
      </Field>
      <Field label={t("country")}>
        <SearchableSelect
          value={facts.originCountry ?? NOT_SET}
          onValueChange={(value) => set({ originCountry: value === NOT_SET ? null : value })}
          triggerClassName="w-full"
          options={countryOptions}
          placeholder={t("chooseCountry")}
          searchPlaceholder={t("searchCountry")}
          emptyMessage={t("noCountry")}
        />
      </Field>
      <Field label={t("description")}>
        <Input
          value={facts.description ?? ""}
          lang="en"
          maxLength={CUSTOMS_DESCRIPTION_MAX}
          placeholder={t("descriptionPlaceholder")}
          onChange={(event) => set({ description: event.target.value.trim() ? event.target.value : null })}
        />
      </Field>
    </FieldRow>
  );
}
