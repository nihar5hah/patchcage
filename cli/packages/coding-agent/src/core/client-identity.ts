import { type ClientIdentity, PI_ATTRIBUTION } from "@earendil-works/pi-ai";
import type { GoogleAiUltraClient } from "@earendil-works/pi-ai/providers/google-ai-ultra";
import { VERSION } from "../config.ts";

/**
 * Google approved upstream pi's OAuth client for pi only; forks must register their own.
 * PatchCage reads optional credentials from environment variables instead of bundling pi's client.
 */
export const PI_GOOGLE_AI_ULTRA_CLIENT: GoogleAiUltraClient | undefined =
	process.env.PATCHCAGE_GOOGLE_AI_ULTRA_CLIENT_ID && process.env.PATCHCAGE_GOOGLE_AI_ULTRA_CLIENT_SECRET
		? {
				clientId: process.env.PATCHCAGE_GOOGLE_AI_ULTRA_CLIENT_ID,
				clientSecret: process.env.PATCHCAGE_GOOGLE_AI_ULTRA_CLIENT_SECRET,
			}
		: undefined;

/**
 * How pi's requests identify it to providers: a detailed `User-Agent` with pi's version, and attribution to pi as a
 * CLI agent.
 */
export function getClientIdentity(): ClientIdentity {
	return {
		userAgent: "detailed",
		version: VERSION,
		client: "pi-coding-agent",
		attribution: PI_ATTRIBUTION,
	};
}
