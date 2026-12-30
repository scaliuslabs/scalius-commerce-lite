import { useOrderCurrency } from "~/hooks/use-order-currency";
import { useOrderForm } from "./OrderFormContext";

/** Money in the new order's currency: its code and a formatter. */
export function useOrderFormMoney(): { code: string; fmt: (amount: number | string) => string } {
  const { currencyCode: code } = useOrderForm();
  const { fmtIn } = useOrderCurrency();
  return { code, fmt: (amount) => fmtIn(amount, code) };
}
