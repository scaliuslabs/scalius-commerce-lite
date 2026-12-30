/** @jsxImportSource @scalius/plugin-sdk/storefront */
// The portal's page: a seller's sales, and a plain form a product to send its photo, so it needs no JavaScript.
import { componentFor, defineStorefront, pageFileProblem, t } from "@scalius/plugin-sdk/storefront";

export interface PortalPageProps {
  seller: boolean;
  sales: Array<{ id: string; order: string; items: string }>;
  products: Array<{ id: string; title: string }>;
  sent: boolean;
  full: boolean;
  problem: string | null;
}

const PortalPage = componentFor(["page"], ({ props, context }) => {
  const { seller, sales, products, sent, full, problem } = props as unknown as PortalPageProps;
  const say = (en: string, bn: string) => t(context, { en, bn });
  if (!seller) return <p>{say("This page is for the shop's sellers. Ask the shop to add you.", "এই পেজটি দোকানের বিক্রেতাদের জন্য। আপনাকে যোগ করতে দোকানকে বলুন।")}</p>;
  const refused = pageFileProblem(problem);
  return (
    <div>
      {sent ? <p role="status">{say("Your photo is on the product.", "আপনার ছবিটি পণ্যে যোগ হয়েছে।")}</p> : null}
      {refused ? <p role="alert">{t(context, refused)}</p> : null}
      {full ? <p role="alert">{say("This product has enough photos. Ask the shop to remove one first.", "এই পণ্যে যথেষ্ট ছবি আছে। আগে দোকানকে একটি ছবি সরাতে বলুন।")}</p> : null}
      <h2>{say("Your sales", "আপনার বিক্রি")}</h2>
      {sales.length === 0 ? <p>{say("Nothing sold yet.", "এখনো কিছু বিক্রি হয়নি।")}</p> : (
        <ul>{sales.map((sale) => <li key={sale.id}><strong>{sale.order}</strong> {sale.items}</li>)}</ul>
      )}
      <h2>{say("Your products", "আপনার পণ্য")}</h2>
      {products.map((product) => (
        <form class="acme-sellers-photo" action="/apps/acme.sellers/photo" method="post" enctype="multipart/form-data">
          <strong>{product.title}</strong>
          <input type="hidden" name="product" value={product.id} />
          <label for={`sellers-${product.id}`}>{say("New photo", "নতুন ছবি")}</label>
          <input id={`sellers-${product.id}`} name="photo" type="file" accept="image/jpeg,image/png,image/webp" required />
          <button type="submit">{say("Add the photo", "ছবি যোগ করুন")}</button>
        </form>
      ))}
    </div>
  );
});

export default defineStorefront({ components: { portal_page: PortalPage } });
