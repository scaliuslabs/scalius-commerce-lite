// The areas of a city by name, for a buyer who types one in the Thana box
// ("Agrabad" is an area of Double Mooring): each is offered with its thana,
// and choosing it chooses both. Loaded with the first name no thana has.
import { placeDisplayName } from "@scalius/shared/place-search";
import { browserApiUrl } from "@/lib/api/browser-url";
import { unwrapEnvelope } from "@/lib/api/unwrap";
import type { ElsewhereChoice } from "./location-combobox";

interface AreaMatch {
  id: string;
  name: string;
  /** The thana it is in. */
  parentId: string | null;
}

/** The pause in typing after which the API is asked. */
const PAUSE_MS = 250;
let newest = 0;

/** The areas named like `query` whose thana the buyer can choose, best match first (the API's place search). */
export async function findAreas(city: string, query: string, thanas: HTMLSelectElement, wanted: (areaId: string) => void): Promise<ElsewhereChoice[]> {
  const mine = ++newest;
  await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
  if (mine !== newest) return [];
  const search = new URLSearchParams({ cityId: city, search: query.trim().slice(0, 120), limit: "20" });
  const response = await fetch(browserApiUrl(`/locations/areas/summaries?${search}`), { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(8_000) });
  const found = response.ok ? unwrapEnvelope<{ locations: AreaMatch[] }>(await response.json()) : null;
  return (found?.locations ?? []).flatMap(({ id, name, parentId }) => {
    const thana = Array.from(thanas.options).find((option) => option.value === parentId);
    return thana ? [{
      id,
      name: `${placeDisplayName(name)}, ${thana.text}`,
      choose() {
        wanted(id);
        thanas.value = thana.value;
        thanas.dispatchEvent(new Event("change", { bubbles: true }));
      },
    }] : [];
  });
}
