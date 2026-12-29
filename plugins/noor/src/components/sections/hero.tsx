// The opening of a page: a photo with its words beside it, or over it on
// computers; several photos as slides that a finger moves; and, for a shop
// that has not chosen a photo yet, its own name beside its newest products.
// On phones the words always stand under the photo, so they read on any photo.

import { Image, Island, Price, t, type SectionProps, type StorefrontFocalPoint, type StorefrontImage, type StorefrontProductCard } from "@scalius/plugin-sdk/storefront";
import { Icon } from "../icons";
import { ProductPhoto } from "../photo";
import { Button, Section, choice, cx, digits, hand, text, type Context } from "../ui";

export interface Opening {
  image: StorefrontImage | null;
  phone_image: StorefrontImage | null;
  focus?: StorefrontFocalPoint | null | undefined;
  phone_focus?: StorefrontFocalPoint | null | undefined;
  eyebrow?: string | null;
  heading: string | null;
  text: string | null;
  label: string | null;
  link: string | null;
  second_label?: string | null;
  second_link?: string | null;
  /** The product the photo shows: its name and price, and the way to it. */
  product?: StorefrontProductCard | null;
  position?: string | null;
}

const LAYOUTS = ["split", "overlay"] as const;
const HEIGHTS = ["s", "m", "l", "screen"] as const;
const PLACES = ["start", "center", "end"] as const;

const at = (point: StorefrontFocalPoint | null | undefined) => (point ? `${point.x}% ${point.y}%` : undefined);

/** A photo that fills its frame around the point the merchant marked: the phone's own photo has its own point. */
function Photo({ slide, sizes, eager }: { slide: Opening; sizes: string; eager: boolean }) {
  const { image, phone_image: phone, focus, phone_focus: phoneFocus } = slide;
  return (
    <picture style={focus || phoneFocus ? { "--noor-focus": at(focus), "--noor-focus-phone": at(phoneFocus) } : undefined}>
      {image && phone ? <source media="(max-width: 47.99rem)" srcset={phone.srcset ?? phone.url} sizes="100vw" width={phone.width} height={phone.height} /> : null}
      <Image image={image ?? phone} sizes={sizes} loading={eager ? "eager" : "lazy"} class="noor-open-img" />
    </picture>
  );
}

function Copy({ slide, context }: { slide: Opening; context: Context }) {
  const heading = text(slide.heading);
  const [label, link, second, secondLink] = [text(slide.label), text(slide.link), text(slide.second_label), text(slide.second_link)];
  return (
    <div class="noor-open-copy">
      {text(slide.eyebrow) ? <p class="noor-eyebrow">{slide.eyebrow}</p> : null}
      {heading ? <h2 class={headline(heading)}>{heading}</h2> : null}
      {text(slide.text) ? <p class="noor-open-text">{slide.text}</p> : null}
      {slide.product ? (
        <a class="noor-open-product" href={slide.product.url}>
          <span>{slide.product.title}</span>
          <Price price={slide.product.price} compareAt={slide.product.compareAt} from={slide.product.priceVaries} context={context} class="noor-price" />
        </a>
      ) : null}
      {(label && link) || (second && secondLink) ? (
        <div class="noor-actions-row">
          {label && link ? <Button href={link} context={context}>{label}</Button> : null}
          {second && secondLink ? <Button href={secondLink} variant="outline" context={context}>{second}</Button> : null}
        </div>
      ) : null}
    </div>
  );
}

/** A headline shouts in a few words; a sentence is set a size down. */
const headline = (words: string) => cx([...words].length > 44 ? "noor-h1" : "noor-display", hand(words));

/** So many words that a phone's first screen holds them and the button only under a lower photo. */
const wordy = (slide: Opening) => [...(text(slide.heading) ?? "")].length + [...(text(slide.text) ?? "")].length / 2 > 45;

/** Words the slide carries; without any the photo stands alone, and is itself the link. */
const speaks = (slide: Opening) => Boolean(text(slide.eyebrow) || text(slide.heading) || text(slide.text) || text(slide.label) || text(slide.second_label) || slide.product);

function Slide({ slide, context, layout, eager, low }: { slide: Opening; context: Context; layout: string; eager: boolean; low: boolean }) {
  const words = speaks(slide);
  const place = choice(slide.position, PLACES, "start");
  const photo = <Photo slide={slide} eager={eager} sizes={words && layout === "split" ? "(min-width: 64rem) 58vw, (min-width: 48rem) 50vw, 100vw" : "100vw"} />;
  return (
    <div class={cx("noor-open", words ? `is-${layout}` : "is-photo", `at-${place}`, words && low && "is-low")}>
      {!words && text(slide.link) ? <a class="noor-open-media" href={slide.link!}>{photo}</a> : <div class="noor-open-media">{photo}</div>}
      {words ? <Copy slide={slide} context={context} /> : null}
    </div>
  );
}

export interface OpeningsSettings {
  slides: Opening[];
  layout: string;
  height: string;
  tone?: string;
  autoplay: boolean;
}

/** One photo, or several as slides. */
export function Openings({ settings, context, instanceId, eager = true }: Pick<SectionProps<OpeningsSettings>, "settings" | "context" | "instanceId"> & { eager?: boolean }) {
  const slides = settings.slides.filter((slide) => slide.image || slide.phone_image);
  if (slides.length === 0) return null;
  const layout = choice(settings.layout, LAYOUTS, "split");
  const height = `h-${choice(settings.height, HEIGHTS, "l")}`;
  // Slides share one photo height, so nothing under them moves.
  const low = slides.some(wordy);
  const draw = (slide: Opening, index: number) => <Slide slide={slide} context={context} layout={layout} eager={eager && index === 0} low={low} />;
  if (slides.length === 1) return <Section name="hero" tone={settings.tone} space="none" bleed><div class={height}>{draw(slides[0]!, 0)}</div></Section>;
  return (
    <Section name="hero" tone={settings.tone} space="none" bleed label={t(context, { en: "Featured", bn: "বিশেষ" })}>
      <Island name="slideshow" hydrate="visible" props={{ autoplay: settings.autoplay }} class={cx("noor-slideshow-island", height)}>
        <ul class="noor-slides" data-track tabindex="0" aria-roledescription="carousel">
          {slides.map((slide, index) => (
            <li class="noor-slide" data-slide aria-roledescription="slide" aria-label={`${digits(context, index + 1)} / ${digits(context, slides.length)}`} id={`noor-${instanceId}-slide-${index}`}>
              {draw(slide, index)}
            </li>
          ))}
        </ul>
        <div class="noor-wrap noor-slides-nav" data-controls hidden>
          <ol class="noor-dots">
            {slides.map((_, index) => (
              <li><button type="button" data-dot={String(index)} aria-current={index === 0 ? "true" : "false"}
                aria-label={t(context, { en: `Slide ${index + 1}`, bn: `স্লাইড ${digits(context, index + 1)}` })} /></li>
            ))}
          </ol>
          {settings.autoplay ? (
            <button type="button" class="noor-round" data-autoplay-toggle
              data-pause-label={t(context, { en: "Pause slideshow", bn: "স্লাইডশো থামান" })}
              data-play-label={t(context, { en: "Play slideshow", bn: "স্লাইডশো চালান" })}
              aria-label={t(context, { en: "Pause slideshow", bn: "স্লাইডশো থামান" })}>
              <span data-pause-icon><Icon name="pause" size={18} /></span>
              <span data-play-icon hidden><Icon name="play" size={18} /></span>
            </button>
          ) : null}
          <button type="button" class="noor-round" data-prev aria-label={t(context, { en: "Previous slide", bn: "আগের স্লাইড" })}><Icon name="back" size={18} /></button>
          <button type="button" class="noor-round" data-next aria-label={t(context, { en: "Next slide", bn: "পরের স্লাইড" })}><Icon name="arrow" size={18} /></button>
        </div>
      </Island>
    </Section>
  );
}

export interface NamedOpeningSettings {
  heading: string | null;
  text: string | null;
  label: string | null;
  link: string | null;
  height: string;
  products: StorefrontProductCard[];
}

/** The opening of a shop without a photo of its own: the photos of its newest products, large, with its name and a sentence under them, beside them on computers. */
export function NamedOpening({ settings, context, eager = true }: { settings: NamedOpeningSettings; context: Context; eager?: boolean }) {
  const heading = text(settings.heading) ?? context.store.name;
  const products = settings.products.filter((product) => product.image).slice(0, 3);
  const open = settings.products.length > 0;
  return (
    <Section name="hero" space="none" bleed>
      <div class={`h-${choice(settings.height, HEIGHTS, "l")}`}>
        <div class={cx("noor-open is-named", `count-${products.length}`)}>
          {products.length > 0 ? (
            <ul class="noor-open-products">
              {products.map((product, index) => (
                <li><a class="noor-table" href={product.url} aria-label={product.title}>
                  <ProductPhoto image={product.image} title={product.title} eager={!eager ? undefined : index === 0 ? "high" : "normal"}
                    sizes={index === 0 ? `(min-width: 48rem) 36vw, ${products.length === 2 ? 50 : products.length === 1 ? 100 : 66}vw` : `(min-width: 48rem) 22vw, ${products.length === 2 ? 50 : 34}vw`} />
                </a></li>
              ))}
            </ul>
          ) : null}
          <div class="noor-open-copy">
            <h2 class={headline(heading)}>{heading}</h2>
            <p class="noor-open-text">{open
              ? text(settings.text) ?? t(context, { en: "Everything we sell, in one place.", bn: "আমাদের সব পণ্য, এক জায়গায়।" })
              : t(context, { en: "We are setting up the shop. Please come back soon.", bn: "দোকান সাজানো চলছে। শিগগিরই আবার আসুন।" })}</p>
            {open ? <div class="noor-actions-row"><Button href={text(settings.link) ?? "/search"} context={context}>{text(settings.label) ?? t(context, { en: "See all products", bn: "সব পণ্য দেখুন" })}</Button></div> : null}
          </div>
        </div>
      </div>
    </Section>
  );
}

export interface SlideshowSettings {
  slides: Opening[];
  autoplay: boolean;
  height: string;
}

/** The section a merchant adds anywhere on a page: slides with their words over the photo. */
export function Slideshow({ settings, context, instanceId }: SectionProps<SlideshowSettings>) {
  return <Openings settings={{ ...settings, layout: "overlay" }} context={context} instanceId={instanceId} />;
}
