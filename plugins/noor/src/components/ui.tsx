// Noor's building blocks: the section shell every section draws in (its
// background tone and spacing), the section head, buttons, stars and the
// product card every grid, rail and the card slot share. All styling is in
// storefront.css (`noor-` classes) on the store's own tokens, so the
// merchant's colours, fonts, radius, density and container width apply.

import {
  Island,
  editable,
  formatNumber,
  plural,
  t,
  type Renderable,
  type StorefrontRenderContext,
} from "@scalius/plugin-sdk/storefront";
import type { StorefrontSettingsOf } from "@scalius/plugin-sdk";
import type { manifest } from "../index";
import { Icon } from "./icons";

export type Context = StorefrontRenderContext;

/** The settings of one of Noor's skins, typed from the manifest: `HeaderProps<SkinSettings<"noor_header">>`. */
export type SkinSettings<Id extends string> = StorefrontSettingsOf<typeof manifest, "skin", Id>;

/** Classes from parts, falsy parts dropped. */
export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

/** A setting's text, or null when it is unset or blank. */
export function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** One of `allowed`, else `fallback` (a select value from an older version of the schema). */
export function choice<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? value as T : fallback;
}

export const TONES = ["plain", "soft", "ink", "accent"] as const;
export const SPACES = ["none", "s", "m", "l"] as const;

/**
 * A section's shell: its background tone (the page, a soft panel, the ink
 * colour or the brand colour) and its vertical spacing, from the density's
 * section gap so Noor's sections sit in the same rhythm as the store's own.
 * `bleed` sections draw edge to edge; the rest sit in the store's container.
 */
export function Section({ name, tone, space, bleed = false, label, children, id }: {
  name: string;
  tone?: unknown;
  space?: unknown;
  bleed?: boolean;
  label?: string | null;
  id?: string;
  children: Renderable;
}) {
  return (
    <section
      class={cx("noor-s", `noor-s-${name}`)}
      data-tone={choice(tone, TONES, "plain")}
      data-space={choice(space, SPACES, "m")}
      aria-label={label ?? undefined}
      id={id}
    >
      {bleed ? children : <div class="noor-wrap">{children}</div>}
    </section>
  );
}

/** The digit zero as the store writes numbers on this page ("০" on a Bangla page). */
export function zeroDigit(context: Context): string {
  return formatNumber(context, 0);
}

/**
 * A number or a text of digits (a year, a phone, a step) in the store's
 * digits on this page ("০১৭১১…" on a Bangla page); everything else stays.
 */
export function digits(context: Context, value: string | number): string {
  const zero = zeroDigit(context);
  const text = String(value);
  if (zero === "0" || zero.length !== 1) return text;
  const base = zero.codePointAt(0)!;
  return text.replace(/[0-9]/g, (digit) => String.fromCodePoint(base + Number(digit)));
}

/** What a section waiting on a merchant's choice (its product) shows: a note in the theme editor, nothing to buyers. */
export function Empty({ context, words }: { context: Context; words: { en: string; bn: string } }) {
  return context.preview ? <Section name="landing-empty" space="s"><p class="noor-empty">{t(context, words)}</p></Section> : null;
}

export function SectionHead({ eyebrow, heading, body, link, linkLabel, align = "start", level = 2, context, children }: {
  eyebrow?: string | null;
  heading?: string | null;
  body?: string | null;
  link?: string | null;
  linkLabel?: string | null;
  align?: "start" | "center";
  level?: 1 | 2;
  context: Context;
  children?: Renderable;
}) {
  if (!eyebrow && !heading && !body && !(link && linkLabel) && !children) return null;
  const Heading = level === 1 ? "h1" : "h2";
  return (
    <header class={cx("noor-head", align === "center" && "is-center")}>
      <div class="noor-head-copy">
        {eyebrow ? <p class="noor-eyebrow" {...editable(context, "eyebrow")}>{eyebrow}</p> : null}
        {heading ? <Heading class="noor-h2" {...editable(context, "heading")}>{heading}</Heading> : null}
        {body ? <p class="noor-lede" {...editable(context, "text")}>{body}</p> : null}
      </div>
      {children || (link && linkLabel) ? (
        <div class="noor-head-side">
          {children}
          {link && linkLabel ? (
            <a class="noor-more" href={link}>
              <span {...editable(context, "link_label")}>{linkLabel}</span>
              <Icon name="arrow" size={16} />
            </a>
          ) : null}
        </div>
      ) : null}
    </header>
  );
}

export function Button({ href, children, variant = "solid", size, editableKey, context, icon, attrs = {} }: {
  href: string;
  children: Renderable;
  /** solid: the brand colour; ink: the text colour; outline; light: white on photos. */
  variant?: "solid" | "ink" | "outline" | "light";
  size?: "small" | "large";
  editableKey?: string;
  context: Context;
  icon?: boolean;
  attrs?: Record<string, string>;
}) {
  return (
    <a class={cx("noor-btn", `is-${variant}`, size && `is-${size}`)} href={href} {...attrs}>
      <span {...(editableKey ? editable(context, editableKey) : {})}>{children}</span>
      {icon ? <Icon name="arrow" size={16} /> : null}
    </a>
  );
}

export function Stars({ value, label }: { value: number; label: string }) {
  const full = Math.round(Math.max(0, Math.min(5, value)));
  return (
    <span class="noor-stars" role="img" aria-label={label}>
      {[0, 1, 2, 3, 4].map((index) => <span class={index < full ? "is-on" : undefined} aria-hidden="true">★</span>)}
    </span>
  );
}

/** A rating as the store writes numbers ("4.6", "৪.৬"). */
export function ratingValue(context: Context, average: number): string {
  return formatNumber(context, average, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

/** "1 review", "12 reviews", "১২টি রিভিউ". */
export function reviewCount(context: Context, count: number): string {
  return plural(context, count, { en: { one: "# review", other: "# reviews" }, bn: { other: "#টি রিভিউ" } });
}

/** A sale badge's percentage ("20%", "২০%"). */
export function percent(context: Context, value: number): string {
  return formatNumber(context, value / 100, { style: "percent" });
}

/** The one sale badge ("−20%"): a left-to-right run, so a right-to-left page never reads it "20%−". */
export function saleBadge(context: Context, percentOff: number, size?: "large") {
  return <span class={size === "large" ? "noor-badge is-sale is-large" : "noor-badge is-sale"}><bdi dir="ltr">−{percent(context, percentOff)}</bdi></span>;
}

export function ratingLabel(context: Context, average: number, count?: number): string {
  const value = ratingValue(context, average);
  const five = formatNumber(context, 5);
  return count === undefined
    ? t(context, { en: `Rated ${value} out of ${five}`, bn: `${five}-এর মধ্যে ${value}` })
    : t(context, { en: `Rated ${value} out of ${five} from ${reviewCount(context, count)}`, bn: `${reviewCount(context, count)}তে ${five}-এর মধ্যে ${value}` });
}

/** A scrolling row with previous and next buttons on computers (the `rail` island). */
export function Rail({ children, label, context, cols }: { children: Renderable; label: string; context: Context; cols?: number }) {
  return (
    <Island name="rail" hydrate="visible" class="noor-rail-island">
      <div class="noor-rail" role="region" aria-label={label} style={cols ? { "--noor-cols": cols } : undefined}>
        {children}
        <div class="noor-rail-nav" data-rail-nav hidden>
          <button type="button" class="noor-round" data-prev aria-label={t(context, { en: "Previous", bn: "আগের" })}><Icon name="back" size={18} /></button>
          <button type="button" class="noor-round" data-next aria-label={t(context, { en: "Next", bn: "পরের" })}><Icon name="arrow" size={18} /></button>
        </div>
      </div>
    </Island>
  );
}
