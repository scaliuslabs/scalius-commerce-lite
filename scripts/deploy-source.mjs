/**
 * The source a deploy ships: the commit, whether the tree differs from it,
 * and the Worker version annotations that record both on Cloudflare.
 *
 * Every Worker version a deploy uploads carries `--tag <commit>` (with
 * `-dirty` when the tree had changes, so a dirty deploy never claims a clean
 * commit) and `--message <git describe --always --dirty>`. The tag is what
 * the running Worker reads from `CF_VERSION_METADATA.tag`: the API's
 * `/api/v1/meta` (`platform.commit`) and the storefront's `/health`
 * (`commit`) report it, and `pnpm release:check` compares it with the commit
 * it expects.
 */
import { execFileSync } from "node:child_process";

/** Cloudflare's limit on a version message. */
const MESSAGE_LIMIT = 100;

function gitIn(cwd) {
  return (args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

/**
 * `{ commit, dirty, describe }` for the checkout at `cwd`, or null when it is
 * not a git checkout (then no commit can be recorded). Untracked files count
 * as dirty: a build bundles them.
 */
export function readDeploySource(cwd, git = gitIn(cwd)) {
  let commit;
  try {
    commit = git(["rev-parse", "--short=12", "HEAD"]);
  } catch {
    return null;
  }
  if (!/^[0-9a-f]{7,40}$/.test(commit ?? "")) return null;
  let dirty;
  try {
    dirty = git(["status", "--porcelain", "--untracked-files=normal"]) !== "";
  } catch {
    dirty = true;
  }
  let describe;
  try {
    describe = git(["describe", "--always", "--dirty"]) || commit;
  } catch {
    describe = commit;
  }
  if (dirty && !describe.endsWith("-dirty")) describe = `${describe}-dirty`;
  return { commit, dirty, describe: describe.slice(0, MESSAGE_LIMIT) };
}

/** The version tag a deploy of `source` sets, or null without a commit. */
export function versionTag(source) {
  return source ? `${source.commit}${source.dirty ? "-dirty" : ""}` : null;
}

/** The Wrangler arguments that annotate an uploaded version with its source ("" without one). */
export function versionAnnotationArgs(source, quote) {
  if (!source) return "";
  return ` --tag ${quote(versionTag(source))} --message ${quote(source.describe)}`;
}

/** One line for an operator: the commit and whether the tree is dirty. */
export function describeDeploySource(source) {
  if (!source) return "not a git checkout: the deployed commit cannot be recorded";
  return `${source.commit}${source.dirty ? " with uncommitted changes (dirty)" : " (clean)"}, ${source.describe}`;
}
