import { courierStatusKey, isCourierCode } from "@scalius/shared/shipment-state";

/** A courier as the store has it connected: its names and what its own status codes say (its app's `statusWords`). */
export interface CourierVocabulary {
  type: string;
  courierName: string;
  statusWords?: Readonly<Record<string, string>>;
}

/**
 * What a courier said, for staff: its app's words for one of its codes, or its
 * own sentence. Null for a code its app has no words for: a raw code never
 * reaches a screen.
 */
export function saidByCourier(
  raw: string | null | undefined,
  courier: string | null | undefined,
  couriers: readonly CourierVocabulary[] | undefined,
): string | null {
  const words = raw?.trim();
  if (!words) return null;
  const own = couriers?.find((each) => each.type === courier || each.courierName === courier)?.statusWords;
  return own?.[courierStatusKey(words)] ?? (isCourierCode(words) ? null : words);
}
