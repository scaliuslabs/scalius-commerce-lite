// Turns the link into a button that opens a panel in the same box. When the store says no (`open()` answers false:
// something else is open), the link does what it does without JavaScript.
import { defineIsland } from "@scalius/plugin-sdk/island";

export default defineIsland((element, _props, context) => {
  const link = element.querySelector<HTMLAnchorElement>(".acme-chat")!;
  const panel = element.querySelector<HTMLElement>(".acme-chat-panel")!;
  const press = (event: MouseEvent) => { if (context.float?.open()) event.preventDefault(); };
  link.addEventListener("click", press);
  const stop = context.float?.onChange((open) => {
    link.hidden = open;
    panel.hidden = !open;
  });
  return () => {
    link.removeEventListener("click", press);
    stop?.();
  };
});
