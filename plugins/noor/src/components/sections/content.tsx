// Noor's telling sections: a line of words, benefits, a story with numbers,
// text, reviews (what buyers said, or photos of it), questions (with FAQPage
// structured data), a video, a wall of photos and the newsletter. Each draws
// nothing while the merchant has given it nothing.

import {
  Image,
  Island,
  raw,
  t,
  type SectionProps,
  type StorefrontImage,
} from "@scalius/plugin-sdk/storefront";
import { Icon } from "../icons";
import { Button, Rail, Section, SectionHead, Stars, choice, cx, digits, hand, ratingLabel, text, type Context } from "../ui";

function paragraphs(value: string | null): string[] {
  return (value ?? "").split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
}

/** The merchant's text: a paragraph whose first line opens with "## " or "### " stands under that line as its heading. The marks never print. */
function Prose({ blocks }: { blocks: readonly string[] }) {
  return (
    <div class="noor-prose">
      {blocks.map((block) => {
        const [first = "", ...rest] = block.split("\n");
        const mark = /^#{2,3}(?:\s|$)/.exec(first);
        const heading = mark ? first.slice(mark[0].length).trim() : "";
        const body = mark ? rest.join("\n").trim() : block;
        return <>{heading ? <h3 class="noor-h4">{heading}</h3> : null}{body ? <p>{body}</p> : null}</>;
      })}
    </div>
  );
}

/** What stands above a section's own content, and its one link. */
export interface Words {
  eyebrow: string | null;
  heading: string | null;
  text: string | null;
  label: string | null;
  link: string | null;
}

/** A link of a section that is read rather than bought from. */
function Onward({ words, context, solid = false }: { words: Pick<Words, "label" | "link">; context: Context; solid?: boolean }) {
  return text(words.label) && text(words.link)
    ? <div class="noor-actions-row"><Button href={words.link!} variant={solid ? "solid" : "outline"} context={context}>{words.label}</Button></div>
    : null;
}

// ── A line of words ──────────────────────────────────────────────────────

export interface MarqueeSettings {
  items: Array<{ text: string | null }>;
  style: string;
}

export function Marquee({ settings, context }: SectionProps<MarqueeSettings>) {
  const items = settings.items.flatMap((item) => (text(item.text) ? [text(item.text)!] : []));
  if (items.length === 0) return null;
  return (
    <section class={cx("noor-marquee", `style-${choice(settings.style, ["solid", "plain"] as const, "plain")}`)} aria-label={t(context, { en: "Highlights", bn: "হাইলাইট" })}>
      <ul tabindex="0">{items.map((item) => <li>{item}</li>)}</ul>
    </section>
  );
}

// ── Benefits ─────────────────────────────────────────────────────────────

export interface PromisesSettings extends Omit<Words, "label" | "link"> {
  items: Array<{ title: string | null; text: string | null }>;
  tone: string;
  spacing: string;
}

/** Up to four short lines, each under a rule of its own: no icon says what a word says. */
export function Promises({ settings, context }: SectionProps<PromisesSettings>) {
  const items = settings.items.filter((item) => text(item.title));
  if (items.length === 0) return null;
  return (
    <Section name="promises" tone={settings.tone} space={settings.spacing} label={text(settings.heading) ? null : t(context, { en: "Good to know", bn: "জেনে রাখুন" })}>
      <SectionHead eyebrow={text(settings.eyebrow)} heading={text(settings.heading)} body={text(settings.text)} context={context} />
      <ul class={cx("noor-promises", `count-${Math.min(items.length, 4)}`)}>
        {items.map((item) => <li><strong>{item.title}</strong>{text(item.text) ? <span>{item.text}</span> : null}</li>)}
      </ul>
    </Section>
  );
}

// ── Story ────────────────────────────────────────────────────────────────

export interface StorySettings extends Words {
  image: StorefrontImage | null;
  image_side: string;
  stats: Array<{ value: string | null; label: string | null }>;
  points: Array<{ text: string | null }>;
  tone: string;
  spacing: string;
}

/** A photo beside the shop's own words, points and numbers; without a photo the heading stands beside them. */
export function Story({ settings, context }: SectionProps<StorySettings>) {
  const heading = text(settings.heading);
  const body = paragraphs(settings.text);
  if (!heading && body.length === 0) return null;
  const stats = settings.stats.filter((stat) => text(stat.value) && text(stat.label));
  const points = settings.points.flatMap((point) => (text(point.text) ? [text(point.text)!] : []));
  const title = (
    <>
      {text(settings.eyebrow) ? <p class="noor-eyebrow">{settings.eyebrow}</p> : null}
      {heading ? <h2 class={cx("noor-h2", hand(heading))}>{heading}</h2> : null}
    </>
  );
  return (
    <Section name="story" tone={settings.tone} space={settings.spacing}>
      <div class={cx("noor-split is-story", !settings.image && "is-text", settings.image_side === "end" && "is-flipped")}>
        {settings.image ? <div class="noor-split-media"><Image image={settings.image} sizes="(min-width: 48rem) 50vw, 100vw" class="noor-cover" /></div>
          : <div class="noor-split-copy">{title}</div>}
        <div class="noor-split-copy">
          {settings.image ? title : null}
          {body.length > 0 ? <Prose blocks={body} /> : null}
          {points.length > 0 ? <ul class="noor-points">{points.map((point) => <li>{point}</li>)}</ul> : null}
          {stats.length > 0 ? <dl class={cx("noor-stats", `count-${stats.length}`)}>{stats.map((stat) => <div><dt>{stat.label}</dt><dd>{digits(context, stat.value!)}</dd></div>)}</dl> : null}
          <Onward words={settings} context={context} />
        </div>
      </div>
    </Section>
  );
}

// ── Text ─────────────────────────────────────────────────────────────────

export interface RichTextSettings extends Words {
  align: string;
  size: string;
  tone: string;
  spacing: string;
}

export function RichText({ settings, context }: SectionProps<RichTextSettings>) {
  const heading = text(settings.heading);
  const body = paragraphs(settings.text);
  if (!heading && body.length === 0) return null;
  const large = choice(settings.size, ["m", "l"] as const, "m") === "l";
  return (
    <Section name="richtext" tone={settings.tone} space={settings.spacing}>
      <div class={cx("noor-richtext", `is-${choice(settings.align, ["start", "center"] as const, "start")}`, heading && body.length > 0 && "is-pair")}>
        <div class="noor-richtext-head">
          {text(settings.eyebrow) ? <p class="noor-eyebrow">{settings.eyebrow}</p> : null}
          {heading ? <h2 class={cx(large ? "noor-display" : "noor-h2", hand(heading))}>{heading}</h2> : null}
        </div>
        {body.length > 0 ? <Prose blocks={body} /> : null}
        <Onward words={settings} context={context} />
      </div>
    </Section>
  );
}

// ── Reviews ──────────────────────────────────────────────────────────────

export interface TestimonialsSettings {
  eyebrow: string | null;
  heading: string | null;
  summary: string | null;
  items: Array<{ quote: string | null; name: string | null; detail: string | null; rating: number | null; photo: StorefrontImage | null }>;
  style: string;
  tone: string;
  spacing: string;
}

/** What buyers said, in their own words or as a photo of a message: only what the merchant copied in, with the stars that buyer gave. */
export function Testimonials({ settings, context }: SectionProps<TestimonialsSettings>) {
  const items = settings.items.filter((item) => (text(item.quote) || item.photo) && text(item.name));
  if (items.length === 0) return null;
  const heading = text(settings.heading);
  // Three stand side by side; more move in a row, or fill columns of their own height.
  const row = choice(settings.style, ["row", "grid"] as const, "row") === "row" && items.length > 3;
  const list = (
    <ul class={cx("noor-reviews", row ? "is-row" : "is-grid", !row && items.length > 3 && "is-many", `count-${Math.min(items.length, 3)}`)} data-track={row ? "" : undefined} tabindex={row ? "0" : undefined}>
      {items.map((item) => (
        <li class="noor-review" data-slide>
          <figure>
            {item.photo ? <Image image={item.photo} sizes="(min-width: 64rem) 28vw, (min-width: 40rem) 44vw, 86vw" alt={item.photo.alt} class="noor-review-photo" /> : null}
            {item.rating ? <Stars value={item.rating} label={ratingLabel(context, item.rating)} /> : null}
            {text(item.quote) ? <blockquote><p>{item.quote}</p></blockquote> : null}
            <figcaption><strong>{item.name}</strong>{text(item.detail) ? <span>{item.detail}</span> : null}</figcaption>
          </figure>
        </li>
      ))}
    </ul>
  );
  return (
    <Section name="testimonials" tone={settings.tone} space={settings.spacing}>
      <SectionHead eyebrow={text(settings.eyebrow)} heading={heading} body={text(settings.summary)} context={context} />
      {row ? <Rail label={heading ?? t(context, { en: "Reviews", bn: "রিভিউ" })} context={context}>{list}</Rail> : list}
    </Section>
  );
}

// ── Questions ────────────────────────────────────────────────────────────

export interface FaqSettings extends Words {
  questions: Array<{ question: string | null; answer: string | null }>;
  structured_data: boolean;
  tone: string;
  spacing: string;
}

/** JSON for a `<script type="application/ld+json">`: nothing in it can close the element. */
function jsonLd(value: unknown) {
  return raw(JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026"));
}

export function Faq({ settings, context }: SectionProps<FaqSettings>) {
  const questions = settings.questions.filter((entry) => text(entry.question) && text(entry.answer));
  if (questions.length === 0) return null;
  const words = text(settings.eyebrow) || text(settings.heading) || text(settings.text) || (text(settings.label) && text(settings.link));
  return (
    <Section name="faq" tone={settings.tone} space={settings.spacing}>
      <div class={cx("noor-faq", !words && "is-bare")}>
        {words ? (
          <div class="noor-faq-head">
            <SectionHead eyebrow={text(settings.eyebrow)} heading={text(settings.heading)} body={text(settings.text)} context={context} />
            <Onward words={settings} context={context} />
          </div>
        ) : null}
        <div class="noor-faq-list">
          {questions.map((entry) => (
            <details class="noor-faq-item">
              <summary><span>{entry.question}</span><Icon name="plus" size={20} /></summary>
              <div class="noor-faq-answer">{paragraphs(entry.answer).map((paragraph) => <p>{paragraph}</p>)}</div>
            </details>
          ))}
        </div>
      </div>
      {settings.structured_data ? (
        <script type="application/ld+json">{jsonLd({
          "@context": "https://schema.org",
          "@type": "FAQPage",
          mainEntity: questions.map((entry) => ({ "@type": "Question", name: entry.question, acceptedAnswer: { "@type": "Answer", text: entry.answer } })),
        })}</script>
      ) : null}
    </Section>
  );
}

// ── Video ────────────────────────────────────────────────────────────────

export interface VideoSettings {
  eyebrow: string | null;
  heading: string | null;
  text: string | null;
  video_url: string | null;
  poster: StorefrontImage | null;
  autoplay: boolean;
  layout: string;
  cta_label: string | null;
  cta_link: string | null;
  tone: string;
  spacing: string;
}

export function VideoFeature({ settings, context }: SectionProps<VideoSettings>) {
  const url = text(settings.video_url);
  if (!url && !settings.poster) return null;
  const layout = choice(settings.layout, ["wide", "split"] as const, "wide");
  const name = text(settings.heading) ?? t(context, { en: "Video", bn: "ভিডিও" });
  const frame = url ? (
    // One button on the photo until it plays; without a script the button opens the video itself.
    <Island name="video" hydrate="visible" props={{ autoplay: settings.autoplay }} class="noor-video-frame">
      <video class="noor-cover" src={url} poster={settings.poster?.url} preload="none" playsinline muted={settings.autoplay} loop={settings.autoplay} aria-label={name} />
      <a class="noor-video-play" href={url} data-play aria-label={t(context, { en: `Play: ${name}`, bn: `চালান: ${name}` })}><Icon name="play" size={24} /></a>
    </Island>
  ) : <div class="noor-video-frame"><Image image={settings.poster} sizes="100vw" class="noor-cover" /></div>;
  const copy = (
    <>
      <SectionHead eyebrow={text(settings.eyebrow)} heading={text(settings.heading)} body={text(settings.text)} context={context} />
      <Onward words={{ label: settings.cta_label, link: settings.cta_link }} context={context} />
    </>
  );
  return (
    <Section name="video" tone={settings.tone} space={settings.spacing}>
      {layout === "split"
        ? <div class="noor-split is-video">{frame}<div class="noor-split-copy">{copy}</div></div>
        : <div class="noor-video-wide">{copy}{frame}</div>}
    </Section>
  );
}

// ── Photo wall ───────────────────────────────────────────────────────────

export interface GallerySettings {
  eyebrow: string | null;
  heading: string | null;
  handle: string | null;
  link: string | null;
  images: Array<{ image: StorefrontImage | null; link: string | null }>;
  tone: string;
  spacing: string;
}

/** A wall without a hole: how many photos fill whole rows, on computers (one row to six, two rows from there) and on phones. */
export function wallOf(count: number): { computer: number; columns: number; phone: number; phoneColumns: number } {
  const computer = count <= 6 ? count : count - (count % 2);
  const phoneColumns = count <= 2 || count === 4 ? Math.min(count, 2) : 3;
  return computer === 0 ? { computer: 0, columns: 0, phone: 0, phoneColumns: 0 } : {
    computer: computer === 7 ? 6 : computer,
    columns: count <= 6 ? count : computer / 2,
    phone: count - (count % phoneColumns),
    phoneColumns,
  };
}

export function Gallery({ settings, context }: SectionProps<GallerySettings>) {
  const images = settings.images.filter((entry) => entry.image).slice(0, 12);
  if (images.length === 0) return null;
  const wall = wallOf(images.length);
  return (
    <Section name="gallery" tone={settings.tone} space={settings.spacing}>
      <SectionHead eyebrow={text(settings.eyebrow)} heading={text(settings.heading)} link={text(settings.link)} linkLabel={text(settings.handle)} context={context} />
      <ul class={cx("noor-wall", `count-${Math.min(images.length, 4)}`)} style={{ "--w": wall.columns, "--w-phone": wall.phoneColumns }}>
        {images.map((entry, index) => {
          const photo = <Image image={entry.image} sizes={`(min-width: 48rem) ${Math.ceil(100 / wall.columns)}vw, ${Math.ceil(100 / wall.phoneColumns)}vw`} class="noor-cover" />;
          return (
            <li class={cx(index >= wall.computer && "is-phone", index >= wall.phone && "is-computer") || undefined}>
              {text(entry.link) ? <a href={entry.link!} aria-label={text(entry.image?.alt) ? undefined : t(context, { en: "Open the photo's link", bn: "ছবির লিংক খুলুন" })}>{photo}</a> : photo}
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

// ── Newsletter ───────────────────────────────────────────────────────────

export interface SignupSettings {
  image: StorefrontImage | null;
  eyebrow: string | null;
  heading: string | null;
  text: string | null;
  button: string | null;
  tone: string;
  spacing: string;
}

/** One line and one button; the store's sign-up page asks for the number and the consent. */
export function SignupCall({ settings, context }: SectionProps<SignupSettings>) {
  const heading = text(settings.heading) ?? t(context, { en: "Hear from us first", bn: "আগে খবর পান" });
  return (
    <Section name="signup" tone={settings.tone} space={settings.spacing}>
      <div class={cx("noor-letter", settings.image && "noor-split")}>
        {settings.image ? <div class="noor-split-media"><Image image={settings.image} alt="" class="noor-cover" sizes="(min-width: 48rem) 50vw, 100vw" /></div> : null}
        <div class="noor-letter-copy">
          <div>
            {text(settings.eyebrow) ? <p class="noor-eyebrow">{settings.eyebrow}</p> : null}
            <h2 class={cx("noor-h2", hand(heading))}>{heading}</h2>
            {text(settings.text) ? <p class="noor-lede">{settings.text}</p> : null}
          </div>
          <Button href="/newsletter" context={context}>{text(settings.button) ?? t(context, { en: "Sign up", bn: "সাইন আপ করুন" })}</Button>
        </div>
      </div>
    </Section>
  );
}
