// just-bash's browser build still imports node:zlib for gzip, which the shell
// leaves out (shell.ts). vite.config.ts puts this in its place.
function unavailable(): never {
  throw new Error("gzip is not available in this shell");
}

export const constants = {};
export const gzipSync = unavailable;
export const gunzipSync = unavailable;
