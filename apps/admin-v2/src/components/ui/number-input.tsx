import * as React from "react";
import { cn } from "@scalius/shared/utils";
import { Input, type InputProps } from "./input";
import { numberText, POINT_DECIMAL, provesDecimal, readNumber, readNumberText, type NumberStyle } from "@scalius/shared/number-text";
import { formatNumber } from "~/i18n";
import { dashboardNumberStyle } from "~/lib/number-style";

/**
 * Reads a typed number the way the store writes numbers (`dashboardNumberStyle`): in
 * any digits, "12,50" is 12.5 in Germany and refused in Bangladesh. Empty text
 * is `null`; text that is not one number is `NaN`, so the caller can say so
 * instead of dropping it.
 */
export function parseLocaleNumber(text: string): number | null {
  return readNumber(text, dashboardNumberStyle());
}

/** A decimal comma, whatever the store's own marks. */
const COMMA_DECIMAL: NumberStyle = { point: "group", comma: "decimal" };

/**
 * What was typed, as a number in plain text. Where the store groups with a
 * comma, "24,99" is still 24.99: no grouping leaves two digits, and the field
 * shows at once how it was read. A number without fractions (`integer`) and
 * one that could be two ("1,250") keep the store's marks.
 */
function typedNumber(typed: string, integer: boolean): string {
  const number = readNumberText(typed, dashboardNumberStyle());
  return number === "NaN" && !integer && provesDecimal(typed.replace(/^\s*[-−]\s*/, ""), ",") ? readNumberText(typed, COMMA_DECIMAL) : number;
}

/** Plain number text with the decimal mark the dashboard prints, no grouping. */
function typedText(plain: string): string {
  return plain
    .replace(".", formatNumber(0.5, { numberingSystem: "latn" }).charAt(1))
    .replace(/[0-9]/gu, (digit) => formatNumber(Number(digit)));
}

/** A form's text ("12.50", "", "abc") as the field reports numbers: "12.5", "", "NaN". */
function plainText(value: string): string {
  return readNumberText(value, POINT_DECIMAL);
}

type NumberInputProps = Omit<InputProps, "value" | "onChange" | "type" | "defaultValue"> & {
  value: number | null | undefined;
  /** Called only when the number changes: `null` for empty, `NaN` for text that isn't a number. */
  onValueChange: (value: number | null) => void;
  /** Whole numbers only (quantities): the phone keyboard shows digits only. */
  integer?: boolean;
  /**
   * Money in a currency paid in whole units (taka): an amount with a fraction
   * ("1234.50") stays as typed, is reported as `NaN` so the form refuses to
   * save it, and shows this message at the field. "1234.00" means 1234.
   */
  wholeUnitsMessage?: string;
  /**
   * Why the typed text is refused, told before `onValueChange` reports `NaN`:
   * `wholeUnitsMessage` for a fraction, `null` for anything else (a valid
   * number, empty, or text that isn't a number). A form shows it in place of
   * its generic "not a number" error.
   */
  onRefusal?: (reason: string | null) => void;
  /** How a number reads once it is settled (saved value, or after leaving the field): "2,500.00" for money. Typing is never rewritten. */
  display?: (value: number) => string;
};

type NumberTextInputProps = Omit<NumberInputProps, "value" | "onValueChange"> & {
  /** The form's own text: the number as programs write it ("12.5"), "" for none. */
  value: string;
  /** Called only when the number changes: the plain text, "" for empty, "NaN" for text that is no number. Never what was typed. */
  onValueChange: (value: string) => void;
};

/**
 * A text field for money and quantities, for a form that keeps them as text. Unlike `type="number"` it keeps
 * Bangla digits and commas instead of silently discarding them, and it never
 * reports a change unless the number itself changed (focus and Tab alone do
 * nothing). Typing is never rewritten: a form that answers it with another
 * value (empty as 0, 15 as the 10 there are) or refuses it shows what it holds
 * once the field is left.
 */
export const NumberTextInput = React.forwardRef<HTMLInputElement, NumberTextInputProps>(
  ({ value: formValue, onValueChange, integer = false, wholeUnitsMessage, onRefusal, display, onBlur, onFocus, onMouseUp, className, ...props }, ref) => {
    // Numbers are plain text here ("12.5", "" for none, "NaN" for no number), so every digit typed is kept.
    const value = plainText(formValue);
    const settled = (number: string) => (number === "" || number === "NaN" ? "" : display ? display(Number(number)) : typedText(number));
    const shown = settled(value);
    const [text, setText] = React.useState(shown);
    // What the field itself wrote last: typed again it is that number, also where its marks could mean two ("1.125").
    const [own, setOwn] = React.useState({ text: shown, number: value });
    const write = (next: string, number: string) => {
      setText(next);
      setOwn({ text: next, number });
    };
    const read = (typed: string) => (typed !== "" && typed === own.text ? own.number : typedNumber(typed, integer));
    /** What the field reports for this text: a fraction in a whole-unit amount is `NaN`. */
    const understood = (typed: string) => {
      const number = read(typed);
      return wholeUnitsMessage && number.includes(".") ? "NaN" : number;
    };
    // Left with text that is no number: marked at once, not only when the form is saved. Cleared by typing on.
    const [left, setLeft] = React.useState(false);
    // The value the text was last settled against; `typed` marks the render that carries the form's answer to a keystroke.
    const [seen, setSeen] = React.useState({ value, typed: false });
    const agrees = understood(text) === value;
    if (seen.typed || seen.value !== value) {
      setSeen({ value, typed: false });
      // Follow outside changes (discard, bulk edit) unless the text already means that number.
      if (!seen.typed && !agrees && text !== shown) write(shown, value);
    }
    return (
      <Input
        ref={ref}
        type="text"
        inputMode={integer || wholeUnitsMessage ? "numeric" : "decimal"}
        autoComplete="off"
        {...props}
        aria-invalid={props["aria-invalid"] ?? ((left && understood(text) === "NaN") || undefined)}
        // Digits of one width, so amounts line up (F4).
        // eslint-disable-next-line shadcn/no-restyle -- numbers are tabular in every number field
        className={cn("tabular-nums", className)}
        value={text}
        // Typing replaces what is there ("0" then "25" is 25, never "025"); the mouse up that
        // ends the click must not clear the selection (Safari does).
        onFocus={(event) => {
          event.currentTarget.select();
          onFocus?.(event);
        }}
        onMouseUp={(event) => {
          event.preventDefault();
          onMouseUp?.(event);
        }}
        onChange={(event) => {
          const next = event.target.value;
          const input = event.currentTarget;
          // Never rewrite what was typed: dropping a decimal point turns
          // "1234.50" into 123450 as the merchant keeps typing.
          setText(next);
          setLeft(false);
          setSeen({ value, typed: true });
          const number = understood(next);
          const fractional = Boolean(wholeUnitsMessage) && read(next).includes(".");
          if (fractional) {
            input.setCustomValidity(wholeUnitsMessage!);
            input.reportValidity();
          } else {
            input.setCustomValidity("");
          }
          // The reason first: a form that validates on this change already knows it.
          onRefusal?.(fractional ? wholeUnitsMessage! : null);
          if (number !== value) onValueChange(number);
        }}
        onBlur={(event) => {
          // Show the number as it was understood ("1,200" becomes "1200", in the page's digits);
          // a fraction in a whole-unit amount stays as typed, still flagged.
          const number = read(text);
          const fractional = Boolean(wholeUnitsMessage) && number.includes(".");
          if (!agrees) write(shown, value);
          else if (number !== "" && number !== "NaN" && !fractional) write(settled(number), number);
          if (!fractional || !agrees) event.currentTarget.setCustomValidity("");
          setLeft(true);
          onBlur?.(event);
        }}
      />
    );
  },
);
NumberTextInput.displayName = "NumberTextInput";

/** The same field for a form that keeps numbers. */
export const NumberInput = React.forwardRef<HTMLInputElement, NumberInputProps>(({ value, onValueChange, ...props }, ref) => (
  <NumberTextInput
    ref={ref}
    {...props}
    value={value === null || value === undefined ? "" : numberText(value)}
    onValueChange={(text) => onValueChange(text === "" ? null : Number(text))}
  />
));
NumberInput.displayName = "NumberInput";

/** A percentage: a number with "%" inside the field (F3), never "(%)" in the label. */
export const PercentInput = React.forwardRef<HTMLInputElement, Omit<NumberInputProps, "prefix" | "suffix">>((props, ref) => (
  <NumberInput ref={ref} {...props} suffix="%" />
));
PercentInput.displayName = "PercentInput";
