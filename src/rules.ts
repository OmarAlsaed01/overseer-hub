// Namespaces, the access map and write validation, in one place.
// Shaped like the future /_meta/access.yml so it can be loaded from there later.

// One namespace per project, plus /shared for facts several projects need.
// Add a project here and in seed-data.ts; ACCESS follows from these lists.
export const PROJECT_NAMESPACES = ["finance", "career", "workshop", "tech", "health", "food", "style"] as const;
export const NAMESPACES = ["shared", "duet", ...PROJECT_NAMESPACES] as const;
export type Namespace = (typeof NAMESPACES)[number];

export const ACCESS: Record<string, { read: Namespace[]; write: Namespace[] }> = {
	// Duet reads everything and writes the owner's decisions to the namespace that owns them.
	duet: { read: [...NAMESPACES], write: [...NAMESPACES] },
	...Object.fromEntries(PROJECT_NAMESPACES.map((p) => [p, { read: [p, "shared"], write: [p, "shared"] }])),
};

export const MAX_LINE = 2000;
export const MAX_KEY = 80;
const PATH_RE = /^\/([a-z0-9-]+)\/([a-z0-9-]+)\.md$/;
const KEY_RE = /^[a-z0-9][a-z0-9-]*$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Files the server writes itself or that index reads build; callers can't target them.
const RESERVED = /\/index\.md$/;

export const SOURCES = ["direct", "mail"] as const;
export type Source = (typeof SOURCES)[number];

export type Check = { ok: true; namespace: Namespace } | { ok: false; error: string };

function fail(rule: string, detail: string): Check {
	return { ok: false, error: `Rejected (${rule}): ${detail}` };
}

export function isProject(project: string): boolean {
	return Object.hasOwn(ACCESS, project);
}

/** Path shape and namespace existence. Shared by reads and writes. */
export function checkPath(path: string): Check {
	const m = PATH_RE.exec(path);
	if (!m) return fail("path", `${JSON.stringify(path)} must look like /<namespace>/<name>.md, lowercase letters, digits and hyphens`);
	if (!(NAMESPACES as readonly string[]).includes(m[1])) return fail("path", `unknown namespace /${m[1]}`);
	return { ok: true, namespace: m[1] as Namespace };
}

export function checkRead(project: string, path: string): Check {
	if (!isProject(project)) return fail("project", `unknown project ${JSON.stringify(project)}`);
	const p = checkPath(path);
	if (!p.ok) return p;
	if (!ACCESS[project].read.includes(p.namespace)) return fail("access", `${project} may not read /${p.namespace}`);
	return p;
}

/**
 * The Hub never stores account or card numbers, not even the last four.
 * These patterns catch the usual shapes. Dates and amounts pass.
 * Returns the name of the shape found, never the text.
 */
export function findAccountNumber(text: string): string | null {
	const shapes: [string, RegExp][] = [
		["long digit run", /\d{8,}/],
		["card-style groups", /\b\d{4}([ -])\d{4}\1\d{4}\b/],
		// "ends in 2027" is a year, so only "ending in/with" and "ends with" count.
		["ending in", /\b(ending\s+(in|with)|ends\s+with)\s*[:#]?\s*\d{4}\b/i],
		["last four", /\blast\s+(4|four)\b[^.\n]{0,25}\d{4}\b/i],
		["masked number", /(?:[x*•]{2,}|\.{3})\s?-?\d{4}\b/i],
		["account tag", /\b(checking|savings|account|acct|card|chk|sav)\b[^.\n]{0,25}[(#]\s?\d{4}\b/i],
	];
	for (const [name, re] of shapes) if (re.test(text)) return name;
	return null;
}

/** Shared by every write: caller, reason and target path. */
function checkWriteTarget(project: string, path: string, reason: string): Check {
	if (!isProject(project)) return fail("project", `unknown project ${JSON.stringify(project)}`);
	if (!reason || !reason.trim()) return fail("reason", "reason is required and must not be blank");
	const p = checkPath(path);
	if (!p.ok) return p;
	if (!ACCESS[project].write.includes(p.namespace)) return fail("namespace", `${project} may not write to /${p.namespace}`);
	return p;
}

export function checkLine(line: string, field = "line"): Check | null {
	if (!line || !line.trim()) return fail(field, `${field} must not be blank`);
	if (/[\r\n]/.test(line)) return fail(field, `${field} must be a single line`);
	if (line.length > MAX_LINE) return fail(field, `${field} is ${line.length} characters; the limit is ${MAX_LINE}`);
	return null;
}

export function checkNumbers(...texts: string[]): Check | null {
	for (const t of texts) {
		const shape = t ? findAccountNumber(t) : null;
		if (shape) return fail("numbers", `looks like an account or card number (${shape}); the Hub never stores those, not even the last four`);
	}
	return null;
}

/** append: the five V0 rules in order, then the account-number check. Errors name the rule, never echo the line. */
export function checkAppend(project: string, path: string, line: string, reason: string): Check {
	const p = checkWriteTarget(project, path, reason);
	if (!p.ok) return p;
	return checkLine(line) ?? checkNumbers(line, reason) ?? p;
}

export interface SetInput {
	project: string;
	path: string;
	key: string;
	value: string;
	reason: string;
	source?: string;
	review_by?: string;
}

/** set: append's rules, plus a valid key, a known source and an optional review date. */
export function checkSet(i: SetInput): Check {
	const p = checkWriteTarget(i.project, i.path, i.reason);
	if (!p.ok) return p;
	if (RESERVED.test(i.path)) return fail("path", "index.md is written by the seed; put facts in another file");
	if (!i.key || i.key.length > MAX_KEY || !KEY_RE.test(i.key))
		return fail("key", `key must be lowercase letters, digits and hyphens, at most ${MAX_KEY} characters`);
	const bad = checkLine(i.value, "value");
	if (bad) return bad;
	if (i.source !== undefined && !(SOURCES as readonly string[]).includes(i.source))
		return fail("source", `source must be one of ${SOURCES.join(", ")}`);
	if (i.review_by !== undefined && i.review_by !== "") {
		if (!DATE_RE.test(i.review_by) || Number.isNaN(Date.parse(`${i.review_by}T00:00:00Z`)))
			return fail("review_by", "review_by must be a date like 2027-01-31");
	}
	return checkNumbers(i.key, i.value, i.reason) ?? p;
}

/** redact and supersede act on an existing row: the caller must be able to write that row's path. */
export function checkRowWrite(project: string, rowPath: string, reason: string): Check {
	return checkWriteTarget(project, rowPath, reason);
}

export function readableNamespaces(project: string): Namespace[] {
	return isProject(project) ? ACCESS[project].read : [];
}
