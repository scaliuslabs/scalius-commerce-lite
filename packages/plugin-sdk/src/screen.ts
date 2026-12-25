// Full screens: the app's own browser code over the whole dashboard window,
// for work a page of blocks cannot do (a till, a label station, a floor
// plan). `src/screens/<id>.ts` and its optional `<id>.css`, declared by
// `admin.screens` in the manifest and built to `screens/<id>.js`. The
// dashboard runs it in a sealed frame under a bar of its own: no cookies, no
// storage, no network. What it may do is `ScreenApi`: call the app's own
// admin routes as the signed-in person, keep calls and values on the device,
// print and scan.
//
//   export default defineScreen(async (screen) => {
//     const { body } = await screen.call<{ products: Product[] }>("catalog");
//     draw(screen.root, body.products, async (sale) => {
//       await screen.queue.add("sell", { id: sale.id, body: sale });
//       await screen.print(receipt(sale));
//     });
//   });

import type { ScreenApi, ScreenModule } from "@scalius/shared/plugins/screens";

export type {
  ScreenAnswer,
  ScreenApi,
  ScreenCallOptions,
  ScreenError,
  ScreenErrorCode,
  ScreenModule,
  ScreenQueuedCall,
} from "@scalius/shared/plugins/screens";

/** A screen's module: `setup` runs once, when its frame opens. */
export function defineScreen(setup: (screen: ScreenApi) => void | Promise<void>): ScreenModule {
  return { abi: 1, setup };
}
