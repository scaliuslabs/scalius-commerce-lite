import { defineIsland } from "@scalius/plugin-sdk/island";

// The button on the photo starts the video in its place and hands over to the
// browser's own controls. One set to play by itself starts silently on screen,
// never for a buyer who asked for less motion. A video the page may not play
// opens by itself, as the button does without a script.
export default defineIsland<{ autoplay?: boolean }>((element, props) => {
  const video = element.querySelector<HTMLVideoElement>("video");
  const button = element.querySelector<HTMLAnchorElement>("[data-play]");
  if (!video || !button) return;
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const start = (failed?: () => void) => { void video.play().catch(() => { button.hidden = false; failed?.(); }); };
  const onPlay = () => { button.hidden = true; video.controls = true; };
  const onPress = (event: Event) => { event.preventDefault(); onPlay(); video.focus(); start(() => window.location.assign(button.href)); };
  const onMotion = () => { if (motion.matches && props?.autoplay) video.pause(); };
  button.addEventListener("click", onPress);
  video.addEventListener("play", onPlay);
  motion.addEventListener("change", onMotion);
  if (props?.autoplay && !motion.matches) { video.muted = true; start(); }
  return () => {
    button.removeEventListener("click", onPress);
    video.removeEventListener("play", onPlay);
    motion.removeEventListener("change", onMotion);
    video.pause();
  };
});
