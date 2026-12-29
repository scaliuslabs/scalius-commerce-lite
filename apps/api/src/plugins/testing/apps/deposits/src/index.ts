// A deposit as the test asks for it: the deposit tests' own app, twice, so two
// apps can answer at once and one of them stops checkout when it cannot.
// `answer` is the function's whole answer in JSON; `fail` throws.
import { definePlugin, PLUGIN_API_VERSION, type PluginManifestInput } from "@scalius/plugin-sdk";

const manifestOf = (id: string, onError: "skip" | "block") => ({
  id,
  name: "Deposits",
  version: "0.1.0",
  apiVersion: PLUGIN_API_VERSION,
  author: { name: "Acme" },
  description: "Asks for the deposit its settings name.",
  functions: [{ point: "checkout.deposit", onError }],
  settings: [
    { key: "answer", label: "Answer", type: "text", default: "{\"deposit\":null}", maxLength: 200 },
    { key: "fail", label: "Fail", type: "boolean", default: false },
  ],
}) satisfies PluginManifestInput;

export const manifest = manifestOf("acme.deposits", "skip");
export const strictManifest = manifestOf("acme.deposits-strict", "block");

const app = (own: typeof manifest) => definePlugin({
  manifest: own,
  functions: {
    "checkout.deposit": (_input, settings) => {
      if (settings.fail) throw new Error("No deposit today");
      return JSON.parse(String(settings.answer));
    },
  },
});

export default app(manifest);
export const strict = app(strictManifest);
