import type { TodoOpEntry, TodoOperation, TodoPhase } from "./todo-types.ts";

export type TodoNormalization = {
	entry?: TodoOpEntry;
	corrections: string[];
	error?: string;
};

type Alias = "init" | "append";

const CONFLICTING_SHAPES =
	'conflicting shapes. Use {"op":"init","list":[...]} to replace the list or {"op":"append","phase":"<active phase>","items":[...]} to add tasks.';

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isOperation(value: unknown): value is TodoOperation {
	switch (value) {
		case "init":
		case "start":
		case "done":
		case "rm":
		case "drop":
		case "append":
		case "view":
			return true;
		default:
			return false;
	}
}

function strings(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const parsed: string[] = [];
	for (const item of value) {
		if (typeof item !== "string") return undefined;
		parsed.push(item);
	}
	return parsed;
}

function list(value: unknown): TodoOpEntry["list"] | undefined {
	if (!Array.isArray(value)) return undefined;
	const parsed: NonNullable<TodoOpEntry["list"]> = [];
	for (const item of value) {
		if (!isRecord(item) || typeof item.phase !== "string") return undefined;
		const items = strings(item.items);
		if (!items) return undefined;
		parsed.push({ phase: item.phase, items });
	}
	return parsed;
}

function nonBlank(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function isBlank(value: unknown): boolean {
	return typeof value === "string" && value.trim() === "";
}

function error(message: string): TodoNormalization {
	return { corrections: [], error: message };
}

function aliasCorrection(alias: Alias, inferred: boolean): string {
	const form =
		alias === "init" ? '{"op":"init","items":[...]}' : '{"op":"append","phase":"<active phase>","items":[...]}';
	if (inferred) {
		return `[auto-corrected] "op" was missing; interpreted as "${alias}" because "${alias}" was provided as an items alias. Always pass op explicitly: ${form}`;
	}
	return `[auto-corrected] "${alias}" was used as an items alias and folded into "items". Use: ${form}`;
}

function inferredCorrection(op: "init" | "append", reason: string, form: string): string {
	return `[auto-corrected] "op" was missing; interpreted as "${op}" because ${reason}. Always pass op explicitly: ${form}`;
}

function hasTasks(phases: readonly TodoPhase[]): boolean {
	return phases.some((phase) => phase.tasks.length > 0);
}

function unexpectedFields(op: string, fields: string[], form: string): TodoNormalization {
	return error(
		`conflicting shapes: "${op}" does not accept ${fields.map((field) => `"${field}"`).join(", ")}. Use: ${form}`,
	);
}

export function normalizeTodoParams(
	raw: Record<string, unknown>,
	currentPhases: readonly TodoPhase[],
): TodoNormalization {
	const rawOp = raw.op;
	if (rawOp === "view") return { entry: { op: "view" }, corrections: [] };
	if (rawOp !== undefined && !isOperation(rawOp)) return error('Invalid "op".');

	const op = isOperation(rawOp) ? rawOp : undefined;
	const task = nonBlank(raw.task);
	const phase = nonBlank(raw.phase);
	const corrections: string[] = [];
	if (op === "start" || op === "done" || op === "drop" || op === "rm") {
		// GPT-5.x-style function calling serializes every schema property and pads
		// omitted strings with "". When BOTH targets arrive blank on rm, the only
		// documented no-target rm form is a bulk clear, so the padding is
		// unambiguous — drop it instead of demanding a field omission the
		// serializer cannot express. Single-blank targets and the destructive-bulk
		// ops (start/done/drop) still error, so a truncated single target never
		// widens into a bulk action.
		if (op === "rm" && isBlank(raw.task) && isBlank(raw.phase)) {
			corrections.push(
				'[auto-corrected] "task" and "phase" were both blank; treated as a bulk clear. ' +
					'For a single target pass the exact text: {"op":"rm","task":"<exact task content>"}.',
			);
		} else if (isBlank(raw.task) && !phase) {
			return error('Blank "task" — pass the exact task text, or omit the field entirely for a bulk operation.');
		} else if (isBlank(raw.phase) && !task) {
			return error('Blank "phase" — pass the exact phase text, or omit the field entirely for a bulk operation.');
		}
	}

	const rawItems = strings(raw.items);
	const aliases: Array<{ name: Alias; items: string[] }> = [];
	for (const name of ["init", "append"] as const) {
		const items = strings(raw[name]);
		if (items && items.length > 0) aliases.push({ name, items });
	}
	if (aliases.length > 1) return error(CONFLICTING_SHAPES);
	if (aliases.length === 1 && rawItems && rawItems.length > 0) return error(CONFLICTING_SHAPES);

	const alias = aliases[0];
	let effectiveItems = rawItems && rawItems.length > 0 ? rawItems : undefined;
	let candidate: Alias | undefined;
	if (alias) {
		if (op && op !== alias.name) return error(CONFLICTING_SHAPES);
		effectiveItems = alias.items;
		candidate = op ? undefined : alias.name;
		corrections.push(aliasCorrection(alias.name, !op));
	}

	const effectiveList = list(raw.list);
	const hasList = Boolean(effectiveList && effectiveList.length > 0);
	let hasItems = Boolean(effectiveItems && effectiveItems.length > 0);
	// A non-empty "list" is the authoritative init shape: initPhases applies
	// list ?? items, so a stray flat "items" beside it carries no meaning.
	// Dropping it (instead of rejecting) breaks the retry loop where a model
	// that fills every schema field keeps re-sending list+items+task+phase
	// under a generic error that never names the stray field. An append
	// candidate keeps the rejection: list belongs to init only.
	const droppedInitFields: string[] = [];
	const initListWins = hasList && (op ?? candidate) !== "append";
	if (hasList && hasItems && !initListWins) return error(CONFLICTING_SHAPES);
	if (initListWins && hasItems) {
		droppedInitFields.push("items");
		effectiveItems = undefined;
		hasItems = false;
	}

	let effectiveOp = op;
	if (!effectiveOp) {
		if (candidate) {
			effectiveOp = candidate;
		} else if (hasList) {
			effectiveOp = "init";
			corrections.push(inferredCorrection("init", '"list" was provided', '{"op":"init","list":[...]}'));
		} else if (hasItems && phase) {
			effectiveOp = "append";
			corrections.push(
				inferredCorrection(
					"append",
					'"items" and "phase" were provided',
					'{"op":"append","phase":"<active phase>","items":[...]}',
				),
			);
		} else if (hasItems && !hasTasks(currentPhases)) {
			effectiveOp = "init";
			corrections.push(
				inferredCorrection("init", '"items" was provided to an empty todo list', '{"op":"init","items":[...]}'),
			);
		} else if (hasItems) {
			return error(
				'Missing "op": use {"op":"init","list":[...]} to replace the list, or {"op":"append","phase":"<active phase>","items":[...]} to add tasks.',
			);
		} else {
			return error('Missing "op". Example: {"op":"init","list":[{"phase":"Setup","items":["..."]}]}');
		}
	}

	switch (effectiveOp) {
		case "init": {
			const hasNonEmptyList = Boolean(effectiveList && effectiveList.length > 0);
			// An empty list beside non-empty items is serializer padding (the
			// mirror of the empty items beside a real list): items content
			// cannot be padding, so it wins. An explicit clear still works
			// when items is absent or empty, preserving list:[] semantics.
			const emptyListDropped = Boolean(effectiveList && effectiveList.length === 0 && effectiveItems);
			if (emptyListDropped) droppedInitFields.push("list");
			if (task && !effectiveList && !effectiveItems) {
				return unexpectedFields("init", ["task"], '{"op":"init","list":[{"phase":"Setup","items":["..."]}]}');
			}
			// task never applies to init; phase only names a flattened init's
			// single phase, so beside a non-empty list it is stray too. Drop
			// strays with a correction instead of rejecting an otherwise
			// unambiguous list/items payload (see initListWins above).
			const dropped = [...droppedInitFields];
			if (task) dropped.push("task");
			if (phase && hasNonEmptyList) dropped.push("phase");
			if (dropped.length > 0) {
				corrections.push(
					`[auto-corrected] "init" ignores ${dropped.map((field) => `"${field}"`).join(", ")}; dropped ${dropped.length === 1 ? "it" : "them"} so the ${hasNonEmptyList ? '"list"' : '"items"'} shape applies. Use only: ${hasNonEmptyList ? '{"op":"init","list":[...]}' : '{"op":"init","items":[...]}'}`,
				);
			}
			const entry: TodoOpEntry = { op: "init" };
			if (effectiveList && !emptyListDropped) entry.list = effectiveList;
			if (effectiveItems) entry.items = effectiveItems;
			if (phase && !hasNonEmptyList) entry.phase = phase;
			return { entry, corrections };
		}
		case "start": {
			const stray: string[] = [];
			if (phase) stray.push("phase");
			if (hasList) stray.push("list");
			if (hasItems) stray.push("items");
			if (stray.length > 0) return unexpectedFields("start", stray, '{"op":"start","task":"<exact task>"}');
			return { entry: task ? { op: "start", task } : { op: "start" }, corrections };
		}
		case "done":
		case "drop":
		case "rm": {
			const stray: string[] = [];
			if (hasList) stray.push("list");
			if (hasItems) stray.push("items");
			if (stray.length > 0) {
				return unexpectedFields(
					effectiveOp,
					stray,
					effectiveOp === "rm"
						? '{"op":"rm","task":"<exact task>"} or {"op":"rm","phase":"<phase>"}'
						: `{"op":"${effectiveOp}","task":"<exact task>"}`,
				);
			}
			const entry: TodoOpEntry = { op: effectiveOp };
			if (task) entry.task = task;
			if (phase) entry.phase = phase;
			return { entry, corrections };
		}
		case "append": {
			const stray: string[] = [];
			if (task) stray.push("task");
			if (hasList) stray.push("list");
			if (stray.length > 0) {
				return unexpectedFields("append", stray, '{"op":"append","phase":"<active phase>","items":[...]}');
			}
			return {
				entry: { op: "append", ...(phase ? { phase } : {}), ...(effectiveItems ? { items: effectiveItems } : {}) },
				corrections,
			};
		}
		case "view":
			return { entry: { op: "view" }, corrections: [] };
	}
}
