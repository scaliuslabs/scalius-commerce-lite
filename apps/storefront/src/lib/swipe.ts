/** How far a finger must move sideways before a slider turns. */
const SWIPE_DISTANCE = 50;

/** One finger's sideways move. A tap sends no move, so it ends where it starts and turns nothing. */
export function createSwipe() {
  let start = 0;
  let end = 0;
  return {
    start(x: number) { start = end = x; },
    move(x: number) { end = x; },
    /** -1: to the previous slide; 1: to the next; 0: not a swipe. */
    turn(): -1 | 0 | 1 {
      const distance = end - start;
      return Math.abs(distance) <= SWIPE_DISTANCE ? 0 : distance > 0 ? -1 : 1;
    },
  };
}
