// Types for scripts/admin-chunk-graph.mjs.

export declare const ADMIN_BUILD_CACHE_DIR: string;
export declare function sha256(content: string | Uint8Array): string;
export declare function chunkGraphPath(adminDir: string, outDir: string): string;
