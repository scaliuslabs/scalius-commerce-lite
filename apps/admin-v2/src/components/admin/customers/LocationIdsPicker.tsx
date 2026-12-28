import { useState } from "react";
import { seededName } from "~/lib/seeded-names";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { TagList } from "~/components/ui/tag-list";
import {
  deliveryLocationByIdQueryOptions,
  deliveryLocationLoader,
  locationOption,
} from "~/lib/api-query-options/delivery";
import { queryKeys } from "~/lib/query-keys";
import { useMessages } from "~/i18n";
import { customerSegmentMessages } from "~/i18n/customer-segments";
import { SEGMENT_VALUES_MAX } from "./segment-draft";

/**
 * Cities or thanas for a segment filter: chips for the chosen ones and a
 * server-searched picker that adds one at a time (the delivery areas list).
 */
export function LocationIdsPicker({
  id,
  type,
  ids,
  onChange,
  disabled = false,
  invalid = false,
  describedBy,
}: {
  id: string;
  type: "city" | "zone";
  ids: readonly string[];
  onChange: (ids: string[]) => void;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
}) {
  const t = useMessages(customerSegmentMessages);
  // Names of places found by the search, so a new chip needs no lookup.
  const [names] = useState(() => new Map<string, string>());
  // A saved place's name is looked up by its id.
  const queryClient = useQueryClient();
  const unnamed = ids.filter((placeId) => !names.has(placeId));
  const saved = useQuery({
    queryKey: [...queryKeys.settings.deliveryLocations(), "names", unnamed],
    queryFn: () => Promise.all(unnamed.map((placeId) => queryClient.ensureQueryData(deliveryLocationByIdQueryOptions(placeId)))),
    enabled: unnamed.length > 0,
  });
  const full = ids.length >= SEGMENT_VALUES_MAX;
  return (
    <div className="space-y-2">
      <TagList
        label={t(type === "city" ? "field.city" : "field.zone")}
        disabled={disabled}
        items={ids.map((placeId) => ({ id: placeId, label: names.get(placeId) ?? saved.data?.find((place) => place?.id === placeId)?.name ?? placeId }))}
        onRemove={(placeId) => onChange(ids.filter((other) => other !== placeId))}
      />
      <SearchableSelect
        id={id}
        value=""
        disabled={disabled || full}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        ariaLabel={t(type === "city" ? "addCity" : "addZone")}
        placeholder={t(type === "city" ? "addCity" : "addZone")}
        searchPlaceholder={t("searchPlaces")}
        emptyMessage={t("noPlaces")}
        triggerClassName="w-full"
        load={deliveryLocationLoader({
          type,
          toOption: (location) => {
            names.set(location.id, seededName(location));
            return { ...locationOption(location), disabled: ids.includes(location.id) };
          },
        })}
        queryKey={[...queryKeys.settings.deliveryLocations(), "picker", "segment", type, ids.join(",")]}
        onValueChange={(value) => {
          if (value && !ids.includes(value) && !full) onChange([...ids, value]);
        }}
      />
    </div>
  );
}
