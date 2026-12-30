/** What has come already, as a promise that answers in the same moment. */
const come = <T>(value: T): Promise<T> => ({
  then: (next?: ((value: T) => unknown) | null) => {
    if (!next) return come(value);
    try {
      const answer = next(value);
      return typeof (answer as PromiseLike<unknown> | null)?.then === "function" ? answer : come(answer);
    } catch (error) {
      return Promise.reject(error);
    }
  },
  catch: () => come(value),
  finally: (last?: (() => void) | null) => { last?.(); return come(value); },
}) as unknown as Promise<T>;

/**
 * The load of a file that is asked for before its parts are needed (on idle, or
 * as the pointer comes near). Once it has come its parts draw in the same
 * moment: otherwise React shows their placeholder first, and one that it has
 * shown it keeps for 300 ms.
 */
export function ahead<File>(load: () => Promise<File>): () => Promise<File> {
  let file: Promise<File> | undefined;
  return () => file ?? load().then((loaded) => {
    file = come(loaded);
    return loaded;
  });
}
