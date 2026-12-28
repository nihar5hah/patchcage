#!/usr/bin/env node
import { setupCli } from "./cli/setup.ts";
import { parseLaunchArgs } from "./core/patchcage-launcher.ts";
import { sharedHostStatus, stopSharedHost } from "./core/patchcage-shared-host.ts";
import { runSharedTerminal } from "./core/patchcage-shared-terminal.ts";
import { main } from "./main.ts";

setupCli();

async function run(): Promise<void> {
	const tty = process.stdin.isTTY === true && process.stdout.isTTY === true;
	const launch = parseLaunchArgs(process.argv.slice(2), tty);
	try {
		if (launch.args[0] === "server") {
			if (launch.args.length !== 2 || !["status", "stop"].includes(launch.args[1])) {
				throw new Error("Usage: patchcage server status|stop");
			}
			if (launch.args[1] === "stop") await stopSharedHost();
			else {
				const host = await sharedHostStatus();
				process.stdout.write(
					host ? `PatchCage server: ${host.url} (PID ${host.pid})\n` : "No saved PatchCage server is running.\n",
				);
			}
		} else if (launch.startGui) await runSharedTerminal(launch.args, launch.guiOnly);
		else {
			await main(launch.args);
		}
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : "PatchCage launch failed"}\n`);
		process.exitCode ||= 1;
	}
}

void run();
