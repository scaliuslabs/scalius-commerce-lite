/** @jsxImportSource @scalius/plugin-sdk/storefront */
// The page a buyer sends photos of a return from: a plain form, so it needs no JavaScript.
import { componentFor, defineStorefront, pageFileProblem, t } from "@scalius/plugin-sdk/storefront";

export interface PhotoPageProps {
  /** Where the form goes: this page, with the order in its address. */
  action: string;
  requests: Array<{ id: string; title: string; photos: number }>;
  sent: boolean;
  missing: boolean;
  problem: string | null;
}

const PhotoPage = componentFor(["page"], ({ props, context }) => {
  const { action, requests, sent, missing, problem } = props as unknown as PhotoPageProps;
  const say = (en: string, bn: string) => t(context, { en, bn });
  if (requests.length === 0) return <p>{say("Ask for the return on your order's page first. Then add its photos here.", "আগে অর্ডারের পেজে ফেরতের অনুরোধ করুন। তারপর এখানে ছবি দিন।")}</p>;
  const refused = pageFileProblem(problem);
  return (
    <form class="acme-returns-photos" action={action} method="post" enctype="multipart/form-data">
      {sent ? <p role="status">{say("Thank you. We have your photos.", "ধন্যবাদ। আপনার ছবি পেয়েছি।")}</p> : null}
      {refused ? <p role="alert">{t(context, refused)}</p> : null}
      {missing ? <p role="alert">{say("Choose the item and at least one photo.", "পণ্যটি এবং অন্তত একটি ছবি বেছে নিন।")}</p> : null}
      <label for="returns-line">{say("Which item?", "কোন পণ্যটি?")}</label>
      <select id="returns-line" name="line" required>
        {requests.map(({ id, title, photos }) => <option value={id}>{photos > 0 ? `${title} (${say("new photos replace the old ones", "নতুন ছবি আগেরগুলোর জায়গায় বসবে")})` : title}</option>)}
      </select>
      <label for="returns-photo">{say("Photos of what is wrong (up to 3)", "কী সমস্যা, তার ছবি (সর্বোচ্চ ৩টি)")}</label>
      <input id="returns-photo" name="photo" type="file" accept="image/jpeg,image/png,image/webp" multiple required />
      <button type="submit">{say("Send the photos", "ছবি পাঠান")}</button>
    </form>
  );
});

export default defineStorefront({ components: { photo_page: PhotoPage } });
