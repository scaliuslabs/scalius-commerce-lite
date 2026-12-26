// Asks the API whether the store has more than one language and records it for
// the sidebar (`lib/store-reach.ts`). Loaded after the first page, reads at
// most every ten minutes, and renders nothing. An unreadable answer (a staff
// member without the settings permission) keeps the page listed: only a
// confirmed "one language" hides it.
import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { getApiV1AdminSettingsLanguages } from "@scalius/api-client/sdk";
import { apiData } from "./api";
import { translationKeys } from "./api-query-options/translations";
import { setSeveralLanguages } from "./store-reach";

export default function StoreReachProbe({ enabled }: { enabled: boolean }) {
  const languages = useQuery({
    queryKey: translationKeys.languages(),
    queryFn: async () => (await apiData(getApiV1AdminSettingsLanguages())).languages,
    enabled,
    staleTime: 10 * 60_000,
    refetchOnWindowFocus: false,
  });
  const several = languages.data ? languages.data.length > 1 : languages.isError ? true : undefined;
  useEffect(() => {
    if (several !== undefined) setSeveralLanguages(several);
  }, [several]);
  return null;
}
