import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { z } from "zod";
import { agyChildEnvironment } from "./environment.ts";
import type { SubscriptionSettings } from "./subscription-settings.ts";

const usageEnvelopeSchema = z
	.object({
		conversation_id: z.string().optional(),
		status: z.literal("SUCCESS"),
		response: z.string().optional(),
		duration_seconds: z.number().optional(),
		num_turns: z.number().optional(),
		usage: z
			.object({
				input_tokens: z.number(),
				output_tokens: z.number(),
				thinking_tokens: z.number(),
				cache_read_tokens: z.number(),
				total_tokens: z.number(),
			})
			.strict()
			.optional(),
		command: z
			.object({
				name: z.literal("usage"),
				data: z
					.object({
						description: z.string().optional(),
						groups: z.array(
							z
								.object({
									name: z.string().min(1),
									description: z.string().optional(),
									buckets: z.array(
										z
											.object({
												id: z.string().min(1),
												name: z.string().min(1),
												description: z.string().optional(),
												window: z.string().min(1),
												remaining_fraction: z.number().min(0).max(1),
												reset_time: z.string().min(1).optional(),
											})
											.strict(),
									),
								})
								.strict(),
						),
					})
					.strict(),
			})
			.strict(),
	})
	.strict();

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 2_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

type UsageChild = ChildProcessByStdio<null, Readable, Readable>;

export class SubscriptionUsageError extends Error {
	constructor(reason: string) {
		super(`Antigravity subscription usage: ${reason}`);
		this.name = "SubscriptionUsageError";
	}
}

export type SubscriptionUsageWindow = {
	readonly group: string;
	readonly label: string;
	readonly remainingPercent: number;
	readonly resetsAt?: string;
};

export type SubscriptionUsageResult = {
	readonly windows: readonly SubscriptionUsageWindow[];
};

export type SubscriptionUsageInput = {
	readonly executable: string;
	readonly settings: SubscriptionSettings;
	readonly cwd: string;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	readonly cleanupTimeoutMs?: number;
};

function signalChildGroup(child: UsageChild, signal: NodeJS.Signals): void {
	try {
		if (process.platform === "win32" || child.pid === undefined) {
			child.kill(signal);
			return;
		}
		process.kill(-child.pid, signal);
	} catch (error) {
		if (!(typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH")) {
			throw error;
		}
	}
}

function abortError(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted", "AbortError");
}

function parseUsageWindows(output: string): readonly SubscriptionUsageWindow[] {
	let payload: z.infer<typeof usageEnvelopeSchema>;
	try {
		payload = usageEnvelopeSchema.parse(JSON.parse(output));
	} catch {
		throw new SubscriptionUsageError("official agy returned an invalid usage response");
	}
	return payload.command.data.groups.flatMap((group) =>
		group.buckets.map((bucket) => ({
			group: group.name,
			label: bucket.name,
			remainingPercent: bucket.remaining_fraction * 100,
			...(bucket.reset_time === undefined ? {} : { resetsAt: bucket.reset_time }),
		})),
	);
}

function collectUsageOutput(child: UsageChild): Promise<{ readonly stdout: string }> {
	return new Promise((resolve, reject) => {
		const stdout: Buffer[] = [];
		let outputBytes = 0;
		let settled = false;
		const fail = (error: Error) => {
			if (settled) return;
			settled = true;
			reject(error);
		};
		const collect = (chunk: Buffer, keep: boolean) => {
			if (settled) return;
			outputBytes += chunk.byteLength;
			if (outputBytes > MAX_OUTPUT_BYTES) {
				fail(new SubscriptionUsageError("output exceeded 1 MiB"));
				return;
			}
			if (keep) stdout.push(chunk);
		};
		child.stdout.on("data", (chunk: Buffer) => collect(chunk, true));
		child.stderr.on("data", (chunk: Buffer) => collect(chunk, false));
		child.once("error", () => {
			fail(new SubscriptionUsageError("failed to start the official agy usage command"));
		});
		child.once("close", (code) => {
			if (settled) return;
			settled = true;
			if (code !== 0) {
				reject(
					new SubscriptionUsageError(
						`official agy usage command failed with code ${code ?? "null"}; run 'agy usage --json' locally for details`,
					),
				);
				return;
			}
			resolve({ stdout: Buffer.concat(stdout).toString("utf8") });
		});
	});
}

async function stopUsageChild(
	child: UsageChild,
	exited: Promise<void>,
	isClosed: () => boolean,
	cleanupTimeoutMs: number,
): Promise<void> {
	if (isClosed()) return;
	signalChildGroup(child, "SIGTERM");
	const sigkillDelayMs = Math.max(50, Math.min(1_000, Math.floor(cleanupTimeoutMs / 2)));
	const killTimer = setTimeout(() => {
		if (!isClosed()) signalChildGroup(child, "SIGKILL");
	}, sigkillDelayMs);
	killTimer.unref?.();
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<void>((resolve) => {
		deadlineTimer = setTimeout(() => {
			if (!isClosed()) {
				signalChildGroup(child, "SIGKILL");
				child.stdout.destroy();
				child.stderr.destroy();
				child.unref();
			}
			resolve();
		}, cleanupTimeoutMs);
		deadlineTimer.unref?.();
	});
	try {
		await Promise.race([exited, deadline]);
	} finally {
		clearTimeout(killTimer);
		if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
	}
}

export async function runSubscriptionUsage(input: SubscriptionUsageInput): Promise<SubscriptionUsageResult> {
	if (input.settings.enabled !== true) {
		throw new SubscriptionUsageError("explicit global subscription opt-in is required");
	}
	const signal = input.signal
		? AbortSignal.any([input.signal, AbortSignal.timeout(input.timeoutMs ?? DEFAULT_TIMEOUT_MS)])
		: AbortSignal.timeout(input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
	signal.throwIfAborted();
	const child = spawn(input.executable, ["usage", "--json"], {
		cwd: input.cwd,
		detached: process.platform !== "win32",
		env: agyChildEnvironment(process.env),
		stdio: ["ignore", "pipe", "pipe"],
		signal,
		windowsHide: true,
	});
	let closed = false;
	const exited = new Promise<void>((resolve) => {
		child.once("close", () => {
			closed = true;
			resolve();
		});
	});
	let rejectAbort: ((error: Error) => void) | undefined;
	const aborted = new Promise<never>((_resolve, reject) => {
		rejectAbort = reject;
	});
	const onAbort = () => rejectAbort?.(abortError(signal));
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		const { stdout } = await Promise.race([collectUsageOutput(child), aborted]);
		return { windows: parseUsageWindows(stdout) };
	} catch (error) {
		if (signal.aborted) throw abortError(signal);
		if (error instanceof SubscriptionUsageError) throw error;
		throw new SubscriptionUsageError("the official agy usage command failed");
	} finally {
		signal.removeEventListener("abort", onAbort);
		await stopUsageChild(
			child,
			exited,
			() => closed,
			Math.max(100, input.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS),
		);
	}
}
