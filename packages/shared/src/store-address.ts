/** The store's own address as one line ("12 Mirpur Road, Dhanmondi, Dhaka 1207, Bangladesh"); "" while it has no street line, since a city alone is nowhere to send a parcel. */
export function storeAddressLine(business: {
  addressLine1?: string | null; addressLine2?: string | null; city?: string | null; stateRegion?: string | null; postalCode?: string | null; country?: string | null;
} | null | undefined): string {
  const [line1, line2, city, state, postcode, country] = [
    business?.addressLine1, business?.addressLine2, business?.city, business?.stateRegion, business?.postalCode, business?.country,
  ].map((part) => part?.trim() ?? "");
  if (!line1 && !line2) return "";
  return [line1, line2, [city, postcode].filter(Boolean).join(" "), state, country].filter(Boolean).join(", ");
}
