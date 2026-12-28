# Bangladesh places

The delivery places of Bangladesh: 66 cities, 1,258 thanas and 10,226 areas, from Pathao's delivery
locations as of 2026-10-07. The Bangladesh pack owns the dataset and loads it when its `places` feature is
turned on ([../README.md](../README.md)). Without the pack, `pnpm places:import` loads it into the local store.

- `places.json` has one place per line:
  - `key`: a stable source key, for example `pathao:area:13193`.
  - `level`: 1 is a city, 2 is a thana, 3 is an area.
  - `parent`: the key of the parent place.
  - `name`.
  - `externalIds`: the courier IDs of the place.
  - `active`: whether the courier delivers there.
  - `homeDelivery` and `pickup`: the availability flags, when Pathao gives them.
  - `legacyId`: the ID a new row takes when it is free, and the second thing an import matches by.
- `manifest.json` has the dataset id (`bd`, the source of the places it creates), the level labels, the counts
  and the SHA-256 of `places.json`, which is the dataset version.

How an import matches a place, and what it leaves alone, is in [docs/PLACES.md](../../../docs/PLACES.md).

## Change the dataset

Do not edit a place by hand: refresh it from Pathao's location API with
`pnpm places:pathao-dataset --credentials <file.json>` and review the diff.

Pathao's feed carries a few rows that are not places. The rules in `src/place-rules.ts` keep them with their
courier ids but switched off: a junk name ("Dhakaaaaaaaa"), a sibling whose name differs only by case or accents,
and a city with nothing below it. A refresh refuses to write a dataset that still offers one.
`pnpm places:pathao-dataset --recheck` applies the rules to the committed dataset without calling Pathao.
