import { isProject, readableNamespaces } from "../rules";
import { ROW_COLUMNS, type LogRow } from "../fold";
import { localDateTime } from "../time";

export const CHANGES_LIMIT = 200;

// Each reader's saved cursor lives in /<namespace>/cursor.md. Those rows aren't news, so changes() skips them.
export const CURSOR_FILE = "cursor.md";
const CURSOR_SQL = `substr(path, -${CURSOR_FILE.length + 1}) != '/${CURSOR_FILE}'`;

/**
 * changes(since): rows after a row id ("42"), an ISO time, or "saved" (the caller's saved cursor),
 * oldest first, limited to the namespaces the caller may read. Always ends with the newest id
 * so the caller can save it with save_cursor once it has acted on the rows.
 */
export async function listChanges(db: D1Database, project: string, since: string): Promise<{ text: string; isError: boolean }> {
	if (!isProject(project)) return { text: `Rejected (project): unknown project ${JSON.stringify(project)}`, isError: true };

	let s = since.trim();
	let header: string | null = null;
	if (s.toLowerCase() === "saved") {
		const saved = await savedCursor(db, project);
		s = String(saved);
		header = `From saved cursor ${saved}.`;
	}
	let where: string;
	let arg: number | string;
	if (/^\d+$/.test(s)) {
		where = "id > ?";
		arg = Number(s);
	} else {
		const t = new Date(s);
		if (!s || Number.isNaN(t.getTime()))
			return { text: "Rejected (since): use a row id like 42 or an ISO time like 2026-11-23T00:00:00Z", isError: true };
		where = "ts > ?";
		arg = t.toISOString();
	}

	const ns = readableNamespaces(project);
	const nsClause = ns.map(() => "substr(path, 1, ?) = ?").join(" OR ");
	const nsArgs = ns.flatMap((n) => [n.length + 2, `/${n}/`]);

	const { results } = await db
		.prepare(
			`SELECT ${ROW_COLUMNS} FROM log
			 WHERE ${where} AND (${nsClause}) AND ${CURSOR_SQL} ORDER BY id LIMIT ?`,
		)
		.bind(arg, ...nsArgs, CHANGES_LIMIT + 1)
		.all<LogRow>();

	const truncated = results.length > CHANGES_LIMIT;
	const rows = results.slice(0, CHANGES_LIMIT);

	const newest = await db
		.prepare(`SELECT MAX(id) AS id FROM log WHERE ${nsClause}`)
		.bind(...nsArgs)
		.first<{ id: number | null }>();

	// A redacted row's text never shows, even in history.
	const redacted = new Set(
		(await db.prepare("SELECT reverts FROM log WHERE op = 'revert' AND redact = 1").all<{ reverts: number }>()).results.map((r) => r.reverts),
	);

	const out = rows.map((r) => {
		let op: string = r.op;
		if (r.op === "revert") op = r.redact ? "redact" : "revert";
		else if (r.key) op = "set";
		const target = r.op === "revert" ? ` reverts #${r.reverts}` : "";
		const key = r.key && r.op !== "revert" ? ` ${r.key}` : "";
		const status = r.status === "unconfirmed" ? " [unconfirmed]" : "";
		const content = redacted.has(r.id) ? "[redacted]" : r.content;
		return `#${r.id} ${localDateTime(r.ts)} ${r.project} ${op} ${r.path}${key}${target}${status} | reason: ${r.reason} | ${content}`;
	});
	if (out.length === 0) out.push("No changes.");
	if (header) out.unshift(header);
	// When truncated, the cursor is the last row shown, so the next call picks up the rest.
	const cursor = truncated ? rows[rows.length - 1].id : (newest?.id ?? 0);
	if (truncated) out.push(`More rows remain. Call again with since=${cursor}.`);
	out.push(`Cursor: ${cursor}`);
	return { text: out.join("\n"), isError: false };
}

/** The caller's saved cursor: the newest live line in /<project>/cursor.md, or 0. */
export async function savedCursor(db: D1Database, project: string): Promise<number> {
	const path = `/${project}/${CURSOR_FILE}`;
	const row = await db
		.prepare(
			`SELECT content FROM log WHERE path = ? AND op = 'append'
			   AND id NOT IN (SELECT reverts FROM log WHERE op = 'revert' AND reverts IS NOT NULL)
			 ORDER BY id DESC LIMIT 1`,
		)
		.bind(path)
		.first<{ content: string }>();
	const n = row ? Number.parseInt(row.content.trim(), 10) : 0;
	return Number.isFinite(n) && n > 0 ? n : 0;
}

/** save_cursor(cursor): remember where this reader got to, after acting on the rows. Never moves past the newest row. */
export async function saveCursor(db: D1Database, project: string, cursor: number, now: Date = new Date()): Promise<{ text: string; isError: boolean }> {
	if (!isProject(project)) return { text: `Rejected (project): unknown project ${JSON.stringify(project)}`, isError: true };
	if (!Number.isInteger(cursor) || cursor < 0) return { text: "Rejected (cursor): cursor must be a row id like 42", isError: true };
	const max = await db.prepare("SELECT MAX(id) AS id FROM log").first<{ id: number | null }>();
	if (cursor > (max?.id ?? 0)) return { text: `Rejected (cursor): ${cursor} is past the newest row`, isError: true };
	const before = await savedCursor(db, project);
	if (cursor < before) return { text: `Rejected (cursor): ${cursor} is behind the saved cursor ${before}; pass a newer one`, isError: true };
	const path = `/${project}/${CURSOR_FILE}`;
	await db
		.prepare("INSERT INTO log (ts, project, path, op, content, reason, key, source, status) VALUES (?, ?, ?, 'append', ?, 'save cursor', 'changes-cursor', 'direct', 'confirmed')")
		.bind(now.toISOString(), project, path, String(cursor))
		.run();
	return { text: `Saved cursor ${cursor} for ${project}.`, isError: false };
}

