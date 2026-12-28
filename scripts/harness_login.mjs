#!/usr/bin/env node
// Re-authorize a Harness OAuth provider used by the PatchCage Web UI.
//
// Why this exists: the Harness keeps provider grants in $DSH_HOME/.credentials.yaml
// under `records["llm-pi-ai/<provider>"]`. When a grant's refresh token is rejected
// (openai-codex answers `refresh_token_reused`, anthropic answers `invalid_grant`),
// no in-app path can repair it: the authorization flows are registered but nothing
// starts them. This script runs the same pi-ai OAuth flow the Harness would, and
// writes the resulting grant back in the exact shape the credential store reads.
//
// usage: node scripts/harness_login.mjs <openai-codex|anthropic> [--dsh-home <dir>]

import { chmodSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SUPPORTED = {
	"openai-codex": { module: "openai-codex.js", exportName: "openaiCodexOAuth" },
	anthropic: { module: "anthropic.js", exportName: "anthropicOAuth" },
};

const [provider, ...rest] = process.argv.slice(2);
if (!provider || !SUPPORTED[provider]) {
	console.error(`usage: node scripts/harness_login.mjs <${Object.keys(SUPPORTED).join("|")}> [--dsh-home <dir>]`);
	process.exit(2);
}
const flagIndex = rest.indexOf("--dsh-home");
if (flagIndex !== -1 && (!rest[flagIndex + 1] || rest[flagIndex + 1].startsWith("--"))) {
	console.error("error: --dsh-home requires a directory argument");
	console.error(`usage: node scripts/harness_login.mjs <${Object.keys(SUPPORTED).join("|")}> [--dsh-home <dir>]`);
	process.exit(2);
}
const home = resolve(flagIndex === -1 ? process.env.DSH_HOME ?? join(homedir(), ".dsh") : rest[flagIndex + 1]);
const credentialsPath = join(home, ".credentials.yaml");
const piRoot = join(home, "profiles", "web", "node_modules", "@earendil-works", "pi-ai");

const { parse, stringify } = await import(pathToFileURL(join(home, "profiles", "web", "node_modules", "yaml", "dist", "index.js")).href);
const { module, exportName } = SUPPORTED[provider];
const flow = (await import(pathToFileURL(join(piRoot, "dist", "auth", "oauth", module)).href))[exportName];

const rl = createInterface({ input: process.stdin, output: process.stdout });
const interaction = {
	signal: AbortSignal.timeout(15 * 60_000),
	notify: (event) => {
		if (event.type === "auth_url") console.error(`Open this URL and approve:\n  ${event.url}`);
		else if (event.type === "device_code") console.error(`Enter code ${event.userCode} at ${event.verificationUri}`);
		else if (event.message) console.error(event.message);
	},
	prompt: async (question) => {
		if (question.type === "select") {
			console.error(question.options.map((option) => `  ${option.id}: ${option.label}`).join("\n"));
			const answer = (await rl.question("method> ")).trim();
			return answer || question.options[0].id;
		}
		return (await rl.question(`${question.message} `)).trim();
	},
};

let credential;
try {
	credential = await flow.login(interaction, { agentName: "dsh" });
} finally {
	rl.close();
}

const document = parse(readFileSync(credentialsPath, "utf8"));
if (document?.version !== 1 || typeof document.records !== "object") {
	throw new Error(`${credentialsPath} is not a version 1 credential store`);
}
const backup = `${credentialsPath}.before-harness-login-${Date.now()}`;
copyFileSync(credentialsPath, backup);
chmodSync(backup, 0o600);
document.records[`llm-pi-ai/${provider}`] = { kind: "grant", payload: credential };
writeFileSync(credentialsPath, `${stringify(document)}\n`, { mode: 0o600 });

console.log(`${provider}: grant written to ${credentialsPath}`);
console.log(`  expires ${new Date(credential.expires).toISOString()}`);
console.log(`  backup  ${backup}`);
console.log("Restart the PatchCage Web UI host to pick it up: patchcage server stop");
