import { checkSet, type SetInput } from "../rules";
import { cancelledIds, ROW_COLUMNS, type LogRow } from "../fold";

const LIVE_KEY_ROW = `
	SELECT MAX(id) FROM log
	WHERE path = ? AND key = ? AND op = 'append'
	  AND id NOT IN (SELECT reverts FROM log WHERE op = 'revert' AND reverts IS NOT NULL)`;

/** The live row for a key in a file, or null if the key has no live value. */
export async function liveKeyRow(db: D1Database, path: string, key: string): Promise<LogRow | null> {
	const { results } = await db
		.prepare(`SELECT ${ROW_COLUMNS} FROM log WHERE path = ? AND (key = ? OR op = 'revert') ORDER BY id`)
		.bind(path, key)
		.all<LogRow>();
	const cancelled = cancelledIds(results);
	const live = results.filter((r) => r.op === "append" && r.key === key && !cancelled.has(r.id));
	return live.length ? live[live.length - 1] : null;
}

/**
 * set(path, key, value, expect): a new value for a key, with a version check.
 * expect is the row id of the value the caller last read (0 for a new key).
 * The check and the insert are one statement, so two writers can't both win.
 */
export async function setFact(
	db: D1Database,
	i: SetInput & { expect: number },
	now: Date = new Date(),
): Promise<{ text: string; isError: boolean }> {
	const check = checkSet(i);
	if (!check.ok) return { text: check.error, isError: true };
	if (!Number.isInteger(i.expect) || i.expect < 0)
		return { text: "Rejected (expect): expect must be the row id you last read for this key, or 0 for a new key", isError: true };

	const source = i.source ?? "direct";
	const status = source === "mail" ? "unconfirmed" : "confirmed";
	const reviewBy = i.review_by ? i.review_by : null;

	const row = await db
		.prepare(
			`INSERT INTO log (ts, project, path, op, content, reason, key, source, status, review_by)
			 SELECT ?, ?, ?, 'append', ?, ?, ?, ?, ?, ?
			 WHERE COALESCE((${LIVE_KEY_ROW}), 0) = ?
			 RETURNING id`,
		)
		.bind(now.toISOString(), i.project, i.path, i.value, i.reason.trim(), i.key, source, status, reviewBy, i.path, i.key, i.expect)
		.first<{ id: number }>();

	if (row) {
		const note = status === "unconfirmed" ? " It is marked unconfirmed until the owning project or the owner sets it again." : "";
		return { text: `Set ${i.key} in ${i.path} as row ${row.id}.${note}`, isError: false };
	}

	// Someone else wrote this key since the caller read it. Point to the current value so the caller can decide.
	const current = await liveKeyRow(db, i.path, i.key);
	// Name the row, never echo its text: the caller reads the file to see it.
	const now_ = current ? `row ${current.id} by ${current.project}` : "no live value (it was removed)";
	return {
		text: `Conflict (expect): ${i.key} in ${i.path} changed since row ${i.expect}. Current is ${now_}. Read ${i.path}, decide, then set again with expect=${current?.id ?? 0}.`,
		isError: true,
	};
}
