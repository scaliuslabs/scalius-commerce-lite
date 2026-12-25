// The live-installs capability: whether apps can be added while the store runs.
// It asks what is really bound, the Worker Loader and the PluginBridge
// loopback export. Kept apart from the sandbox loader so asking costs no
// import of the sandbox wrapper module.
import type { PluginBridgeProps } from "../bridge";

export type PluginBridgeFactory = (options: { props: PluginBridgeProps }) => unknown;

/** The loopback binding for the `PluginBridge` entrypoint re-exported by the Worker entry. */
export function pluginBridgeFactory(ctx: ExecutionContext): PluginBridgeFactory | null {
  const exportsObject = (ctx as unknown as { exports?: Record<string, unknown> }).exports;
  const factory = exportsObject?.PluginBridge;
  return typeof factory === "function" ? factory as PluginBridgeFactory : null;
}

export function canInstallLive(env: Env, ctx: ExecutionContext): boolean {
  return Boolean(env.LOADER) && pluginBridgeFactory(ctx) !== null;
}
