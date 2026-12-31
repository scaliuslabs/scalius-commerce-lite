// Types for scripts/admin-chat-extension.mjs (imported by apps/admin-v2/vite.config.ts).

import type { Plugin } from "vite";

export declare function packChatExtension(): Promise<Buffer>;
export declare function adminChatExtensionDownload(path: string): Plugin;
