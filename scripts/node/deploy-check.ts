import { execFileSync } from "node:child_process";
import { pricingRates, settings, type Settings } from "../../src/vaniops/node/config.js";
import { isMain, parseCli, runMain } from "./cli.js";

/** Pure validation of a production configuration; returns the first problem or undefined. */
export function validateProd(cfg: Pick<Settings, "daily_max_spend_usd" | "daily_max_audio_minutes">,
  rates: Record<string, number | null>, env: NodeJS.ProcessEnv = process.env) {
  for (const [cap, name] of [[cfg.daily_max_spend_usd, "DAILY_MAX_SPEND_USD"], [cfg.daily_max_audio_minutes, "DAILY_MAX_AUDIO_MINUTES"]] as const) {
    if (cap === null || cap <= 0) return `${name} must be positive`;
  }
  if (Object.values(rates).some((rate) => rate === null || rate <= 0)) return "Verified positive rates are required in pricing.yaml";
  if (env.FIRESTORE_EMULATOR_HOST) return "Unset FIRESTORE_EMULATOR_HOST before a production deployment";
}

if (isMain(import.meta.url)) {
  await runMain(() => {
    const {values, error} = parseCli("deploy_check", "Check production configuration and Secret Manager metadata before a deployment.", {
      project: {type: "string", required: true, help: "Google Cloud project"},
      "token-secret": {type: "string", default: "vaniops-shared-token", help: "Secret Manager secret holding the shared token; empty when only sign-in is used"},
      "config-only": {type: "boolean", help: "Skip network for local checks"},
    });
    const project = values.project as string;
    const secret = values["token-secret"] as string;
    let cfg: Settings;
    try {
      cfg = settings({...process.env, ENV: "prod", REPO_BACKEND: "firestore", LIVE_BACKEND: "adk",
        GOOGLE_CLOUD_PROJECT: project,
        // A placeholder: the real value stays in Secret Manager and is never read here.
        SHARED_TOKEN: secret ? "held-in-secret-manager-placeholder" : ""});
    } catch (cause) { return error((cause as Error).message); }
    const problem = validateProd(cfg, pricingRates(cfg));
    if (problem) error(problem);
    if (secret && !values["config-only"]) {
      const state = execFileSync("gcloud", ["secrets", "versions", "describe", "latest", `--secret=${secret}`,
        `--project=${project}`, "--format=value(state)"], {encoding: "utf8"});
      if (state.trim() !== "ENABLED") error("The latest shared token secret version is not enabled");
    }
    process.stdout.write(values["config-only"] ? "Production settings passed.\n" : "Deployment preflight passed.\n");
  });
}
