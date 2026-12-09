import { chmodSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runSubscriptionUsage } from "../../src/core/extensions/builtin/antigravity-acp/subscription-usage.ts";

const roots: string[] = [];
const spawnedHelperPids: number[] = [];
afterEach(() => {
	for (const pid of spawnedHelperPids.splice(0)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch (error) {
			if (!(typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH")) {
				throw error;
			}
		}
	}
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

function usageResponse(remainingFraction = 0.84): string {
	return JSON.stringify({
		status: "SUCCESS",
		response: "localized display text is not parsed",
		command: {
			name: "usage",
			data: {
				groups: [
					{
						name: "Gemini Models",
						buckets: [
							{
								id: "gemini-weekly",
								name: "Weekly Limit Remaining",
								window: "weekly",
								remaining_fraction: remainingFraction,
								reset_time: "2026-12-13T08:09:43Z",
							},
						],
					},
					{
						name: "Claude and GPT models",
						buckets: [
							{
								id: "3p-5h",
								name: "Five Hour Limit Remaining",
								window: "5h",
								remaining_fraction: 1,
							},
						],
					},
				],
			},
		},
	});
}

function executable(mode: string, response = usageResponse()): { readonly path: string; readonly cwd: string } {
	const cwd = mkdtempSync(join(tmpdir(), "agy-usage-test-"));
	roots.push(cwd);
	const path = join(cwd, "agy.cjs");
	writeFileSync(
		path,
		`#!/usr/bin/env node
const fs = require("node:fs");
const mode = ${JSON.stringify(mode)};
const response = ${JSON.stringify(response)};
if (process.argv.slice(2).join(" ") !== "usage --json") process.exit(8);
if (process.env.GEMINI_API_KEY || process.env.GOOGLE_APPLICATION_CREDENTIALS) process.exit(7);
if (mode === "ignore-term") {
  process.on("SIGTERM", () => {});
  fs.writeFileSync(${JSON.stringify(join(cwd, "started"))}, String(process.pid));
  setInterval(() => {}, 30000);
} else if (mode === "hang") {
  fs.writeFileSync(${JSON.stringify(join(cwd, "started"))}, String(process.pid));
  setInterval(() => {}, 30000);
} else if (mode === "leaked-pipe-helper") {
  const helper = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    detached: true,
    stdio: ["ignore", process.stdout, process.stderr],
  });
  fs.writeFileSync(${JSON.stringify(join(cwd, "helper.pid"))}, String(helper.pid));
  helper.unref();
  process.exit(0);
} else if (mode === "overflow") {
  process.stdout.write("x".repeat(1024 * 1024 + 1));
} else if (mode === "error") {
  process.stderr.write("account=user@example.test credential-helper=/secret/path");
  process.exit(3);
} else {
  process.stdout.write(response);
}
`,
	);
	chmodSync(path, 0o700);
	return { path, cwd };
}

describe("Antigravity subscription usage", () => {
	test("returns structured quota windows from the official command payload", async () => {
		vi.stubEnv("GEMINI_API_KEY", "must-not-inherit");
		vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "/must-not-inherit");
		const command = executable("success");

		const result = await runSubscriptionUsage({
			executable: command.path,
			cwd: command.cwd,
			settings: { enabled: true },
		});

		expect(result).toEqual({
			windows: [
				{
					group: "Gemini Models",
					label: "Weekly Limit Remaining",
					remainingPercent: 84,
					resetsAt: "2026-12-13T08:09:43Z",
				},
				{
					group: "Claude and GPT models",
					label: "Five Hour Limit Remaining",
					remainingPercent: 100,
				},
			],
		});
	});

	test.each([
		["wrong command", JSON.stringify({ status: "SUCCESS", command: { name: "models", data: { groups: [] } } })],
		["out-of-range fraction", usageResponse(1.01)],
		["unknown envelope field", usageResponse().replace('"status":"SUCCESS"', '"status":"SUCCESS","unexpected":true')],
		[
			"unknown group field",
			usageResponse().replace('"name":"Gemini Models"', '"name":"Gemini Models","unexpected":true'),
		],
		[
			"unknown bucket field",
			usageResponse().replace('"id":"gemini-weekly"', '"id":"gemini-weekly","unexpected":true'),
		],
	])("rejects %s instead of claiming quota data", async (_name, response) => {
		const command = executable("success", response);

		await expect(
			runSubscriptionUsage({
				executable: command.path,
				cwd: command.cwd,
				settings: { enabled: true },
			}),
		).rejects.toThrow("invalid usage response");
	});

	test("redacts account-backed CLI diagnostics", async () => {
		const command = executable("error");

		let message = "";
		try {
			await runSubscriptionUsage({
				executable: command.path,
				cwd: command.cwd,
				settings: { enabled: true },
			});
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toContain("official agy usage command failed with code 3");
		expect(message).not.toMatch(/user@example|secret\/path/);
	});

	test("bounds output before parsing", async () => {
		const command = executable("overflow");

		await expect(
			runSubscriptionUsage({
				executable: command.path,
				cwd: command.cwd,
				settings: { enabled: true },
			}),
		).rejects.toThrow("output exceeded 1 MiB");
	});

	test("terminates an active usage process when the caller aborts", async () => {
		const command = executable("hang");
		const controller = new AbortController();
		const watcher = watch(command.cwd, (_event, filename) => {
			if (filename === "started") controller.abort(new Error("usage cancelled"));
		});
		try {
			await expect(
				runSubscriptionUsage({
					executable: command.path,
					cwd: command.cwd,
					settings: { enabled: true },
					signal: controller.signal,
					cleanupTimeoutMs: 250,
				}),
			).rejects.toThrow("usage cancelled");
			const pid = Number(readFileSync(join(command.cwd, "started"), "utf8"));
			expect(() => process.kill(pid, 0)).toThrow();
		} finally {
			watcher.close();
		}
	});

	test("escalates to SIGKILL when the usage process ignores SIGTERM", async () => {
		const command = executable("ignore-term");
		await expect(
			runSubscriptionUsage({
				executable: command.path,
				cwd: command.cwd,
				settings: { enabled: true },
				timeoutMs: 500,
				cleanupTimeoutMs: 300,
			}),
		).rejects.toThrow();
		const pid = Number(readFileSync(join(command.cwd, "started"), "utf8"));
		expect(() => process.kill(pid, 0)).toThrow();
	});

	test("bounds cleanup when a descendant retains stdout and stderr", async () => {
		const command = executable("leaked-pipe-helper");
		const controller = new AbortController();
		const watcher = watch(command.cwd, (_event, filename) => {
			if (filename === "helper.pid") controller.abort(new Error("abort with leaked pipe"));
		});
		const startedAt = Date.now();
		try {
			await expect(
				runSubscriptionUsage({
					executable: command.path,
					cwd: command.cwd,
					settings: { enabled: true },
					signal: controller.signal,
					cleanupTimeoutMs: 250,
				}),
			).rejects.toThrow("abort with leaked pipe");
			expect(Date.now() - startedAt).toBeLessThan(5_000);
			const helperPid = Number(readFileSync(join(command.cwd, "helper.pid"), "utf8"));
			if (Number.isInteger(helperPid) && helperPid > 0) spawnedHelperPids.push(helperPid);
		} finally {
			watcher.close();
		}
	});

	test("refuses a pre-aborted caller before starting the official CLI", async () => {
		const controller = new AbortController();
		controller.abort(new Error("usage cancelled"));

		await expect(
			runSubscriptionUsage({
				executable: "/missing",
				cwd: tmpdir(),
				settings: { enabled: true },
				signal: controller.signal,
			}),
		).rejects.toThrow("usage cancelled");
	});
});
