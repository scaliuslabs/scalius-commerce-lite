// Loaded into Wrangler by split-api-bundle.mjs: the one Worker bundle it makes
// with esbuild is made as chunks. Wrangler takes the only output with an
// `entryPoint` as the Worker; with chunks every dynamic import has one too, so
// the metafile keeps the Worker's own. Wrangler's `sourceRoot` is this machine's
// absolute path, so the maps go without: their sources are already relative.
const Module = require("node:module");

const load = Module._load;
Module._load = function (request, ...rest) {
  const loaded = load.call(this, request, ...rest);
  if (request !== "esbuild") return loaded;
  return {
    ...loaded,
    async build(options) {
      if (!options.bundle || options.format !== "esm" || !options.outdir) return loaded.build(options);
      const result = await loaded.build({ ...options, splitting: true, sourceRoot: undefined });
      const entry = `${options.entryNames}.js`;
      for (const [path, output] of Object.entries(result.metafile.outputs)) {
        if (path.split("/").at(-1) !== entry) delete output.entryPoint;
      }
      return result;
    },
  };
};
