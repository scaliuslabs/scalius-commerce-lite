import { defineMessages } from "./index";

/** What a screen reader hears while something is moved with the keyboard. */
export const dragMessages = defineMessages({
  en: {
    help: "Press Space to pick this up, the arrow keys to move it, Space to drop it and Escape to cancel.",
    pickedUp: "Picked up {name}.",
    over: "{name}: {place}.",
    dropped: "Dropped {name}: {place}.",
    back: "{name} is back where it was.",
    position: "position {position} of {count}",
    before: "above {target}",
    inside: "inside {target}",
    after: "below {target}",
  },
  bn: {
    help: "তুলতে Space চাপুন, সরাতে তীর কী, রাখতে Space এবং বাতিল করতে Escape।",
    pickedUp: "{name} তোলা হয়েছে।",
    over: "{name}: {place}।",
    dropped: "{name} রাখা হয়েছে: {place}।",
    back: "{name} আগের জায়গায় ফিরে গেছে।",
    position: "{count}টির মধ্যে {position} নম্বর",
    before: "{target}-এর উপরে",
    inside: "{target}-এর ভিতরে",
    after: "{target}-এর নিচে",
  },
});
