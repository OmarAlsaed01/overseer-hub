import { checkLine, checkNumbers, checkRowWrite } from "../rules";
import { ROW_COLUMNS, type LogRow } from "../fold";

type Result = { text: string; isError: boolean };
const err = (text: string): Result => ({ text, isError: true });

/** Loads the target row and checks it can be replaced or hidden by this caller. */
async function target(db: D1Database, project: string, row: number, reason: string): Promise<LogRow | Result> {
	if (!Number.isInteger(row) || row < 1) return err("Rejected (row): row must be a row id like 42");
	const r = await db.prepare(`SELECT ${ROW_COLUMNS} FROM log WHERE id = ?`).bind(row).first<LogRow>();
	if (!r) return err(`Rejected (row): no row ${row}`);
	if (r.op === "revert") return err(`Rejected (row): row ${row} is itself a revert`);
	const c = checkRowWrite(project, r.path, reason);
	if (!c.ok) return err(c.error);
	const numbers = checkNumbers(reason);
	if (numbers && !numbers.ok) return err(numbers.error);
	const done = await db.prepare("SELECT id FROM log WHERE op = 'revert' AND reverts = ?").bind(row).first<{ id: number }>();
	if (done) return err(`Rejected (row): row ${row} was already replaced or redacted by row ${done.id}`);
	return r;
}

/**
 * redact(row): hides a row's text from read and changes. The row stays in the log;
 * removing it from storage for good is a separate maintenance step.
 */
export async function redactRow(db: D1Database, project: string, row: number, reason: string, now: Date = new Date()): Promise<Result> {
	const t = await target(db, project, row, reason);
	if ("isError" in t) return t;
	const r = await db
		.prepare(
			`INSERT INTO log (ts, project, path, op, content, reason, reverts, key, redact)
			 SELECT ?, ?, ?, 'revert', '', ?, ?, ?, 1
			 WHERE NOT EXISTS (SELECT 1 FROM log WHERE op = 'revert' AND reverts = ?)
			 RETURNING id`,
		)
		.bind(now.toISOString(), project, t.path, reason.trim(), row, t.key ?? null, row)
		.first<{ id: number }>();
	if (!r) return err(`Rejected (row): row ${row} was replaced or redacted at the same moment; read it again`);
	return { text: `Redacted row ${row} in ${t.path} as row ${r.id}. Its text no longer shows in read or changes.`, isError: false };
}

/**
 * supersede(row, line): one line replaces another, keeping the old row's key.
 * Both inserts run in one transaction, and the new line only lands if this call's revert did.
 */
export async function supersedeRow(
	db: D1Database,
	project: string,
	row: number,
	line: string,
	reason: string,
	now: Date = new Date(),
): Promise<Result> {
	const t = await target(db, project, row, reason);
	if ("isError" in t) return t;
	const bad = checkLine(line) ?? checkNumbers(line);
	if (bad && !bad.ok) return err(bad.error);

	const ts = now.toISOString();
	const [revert, added] = await db.batch<{ id: number }>([
		db
			.prepare(
				`INSERT INTO log (ts, project, path, op, content, reason, reverts, key)
				 SELECT ?, ?, ?, 'revert', '', ?, ?, ?
				 WHERE NOT EXISTS (SELECT 1 FROM log WHERE op = 'revert' AND reverts = ?)
				 RETURNING id`,
			)
			.bind(ts, project, t.path, reason.trim(), row, t.key ?? null, row),
		db
			.prepare(
				`INSERT INTO log (ts, project, path, op, content, reason, key, source, status)
				 SELECT ?, ?, ?, 'append', ?, ?, ?, 'direct', 'confirmed'
				 WHERE (SELECT COUNT(*) FROM log WHERE op = 'revert' AND reverts = ?) = 1
				   AND (SELECT MAX(id) FROM log WHERE op = 'revert' AND reverts = ?) = (SELECT MAX(id) FROM log)
				 RETURNING id`,
			)
			.bind(ts, project, t.path, line, reason.trim(), t.key ?? null, row, row),
	]);
	const newId = added.results[0]?.id;
	if (!revert.results[0] || !newId) return err(`Rejected (row): row ${row} was replaced or redacted at the same moment; read it again`);
	return { text: `Row ${row} in ${t.path} is replaced by row ${newId}.`, isError: false };
}
