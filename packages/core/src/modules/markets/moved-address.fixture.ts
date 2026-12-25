// A market's web address changed again and again, for every database: the old
// ones lead to the newest in one hop, and an address in use never redirects.
import { asc } from "drizzle-orm";
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import { urlRedirects } from "@scalius/database/schema";
import { ConflictError } from "@scalius/core/errors";
import { createMarket, updateMarket } from "./markets.service";

export async function expectOldAddressesToFollow(db: Database): Promise<void> {
    const redirects = async () => (await db.select({ from: urlRedirects.fromPath, to: urlRedirects.toPath }).from(urlRedirects)
        .orderBy(asc(urlRedirects.fromPath))).map((row) => `${row.from} ${row.to}`);
    const uk = await createMarket(db, { name: "UK", status: "active", countries: ["GB"], presence: { value: "en-uk", locale: "en" } });
    const move = (expectedRevision: number, value: string) =>
        updateMarket(db, uk.id, { expectedRevision, presence: { value, locale: value.slice(0, 2) } });
    expect(await redirects()).toEqual([]);

    await move(1, "en-br");
    await move(2, "en-gb");
    expect(await redirects()).toEqual(["/en-br /en-gb", "/en-uk /en-gb"]);
    // A save another editor overtook writes none.
    await expect(move(2, "en-xx")).rejects.toBeInstanceOf(ConflictError);
    expect(await redirects()).toEqual(["/en-br /en-gb", "/en-uk /en-gb"]);
    // Back at its first address, then in another language: its only address moved.
    await move(3, "en-uk");
    expect(await redirects()).toEqual(["/en-br /en-uk", "/en-gb /en-uk"]);
    await move(4, "cy-uk");
    expect(await redirects()).toEqual(["/en-br /cy-uk", "/en-gb /cy-uk", "/en-uk /cy-uk"]);
    // Another market takes an old address: it is a page again.
    await createMarket(db, { name: "Brazil", status: "active", countries: ["BR"], presence: { value: "en-br", locale: "en" } });
    expect(await redirects()).toEqual(["/en-gb /cy-uk", "/en-uk /cy-uk"]);
    // The same address saved again, and an address given up, change none.
    await move(5, "cy-uk");
    await updateMarket(db, uk.id, { expectedRevision: 6, presence: null });
    expect(await redirects()).toEqual(["/en-gb /cy-uk", "/en-uk /cy-uk"]);

    // A market in two languages moves both, each to its own; one taken away leads nowhere of its own
    // (`gonePresenceTarget` finds the market by its country).
    const belgium = await createMarket(db, { name: "Belgium", status: "active", countries: ["BE", "NL"], presence: { value: "nl-nl", locale: "nl" }, languages: ["nl", "fr"] });
    await updateMarket(db, belgium.id, { expectedRevision: 1, presence: { value: "nl-be", locale: "nl" }, languages: ["nl", "fr"] });
    expect((await redirects()).slice(2)).toEqual(["/fr-nl /fr-be", "/nl-nl /nl-be"]);
    await updateMarket(db, belgium.id, { expectedRevision: 2, languages: ["nl"] });
    expect((await redirects()).slice(2)).toEqual(["/fr-nl /fr-be", "/nl-nl /nl-be"]);
}
