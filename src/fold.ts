// Rebuilds a file from its log rows.
// append adds a line; a keyed append (from set) replaces the live line with the same key;
// write resets the file; revert cancels the row it names (redact is a revert that also hides text).
import { localDate } from "./time";

export interface LogRow {
	id: number;
	ts: string;
	project: string;
	path: string;
	op: "append" | "write" | "revert";
	content: string;
	reason: string;
	reverts: number | null;
	key?: string | null;
	source?: string | null;
	status?: string | null;
	review_by?: string | null;
	redact?: number | null;
}

export const ROW_COLUMNS = "id, ts, project, path, op, content, reason, reverts, key, source, status, review_by, redact";

/** Row ids cancelled by a revert (or redact) row in this set. */
export function cancelledIds(rows: LogRow[]): Set<number> {
	return new Set(rows.filter((r) => r.op === "revert" && r.reverts != null).map((r) => r.reverts as number));
}

function render(r: LogRow): string {
	const tags: string[] = [];
	if (r.status === "unconfirmed") tags.push(`unconfirmed${r.source === "mail" ? ", from mail" : ""}`);
	if (r.review_by) tags.push(`review by ${r.review_by}`);
	const tagText = tags.length ? ` [${tags.join("; ")}]` : "";
	const body = r.key ? `${r.key}: ${r.content}` : r.content;
	return `- ${body}${tagText} (${r.project}, ${localDate(r.ts)}, #${r.id})`;
}

export function fold(rows: LogRow[]): string[] {
	const sorted = [...rows].sort((a, b) => a.id - b.id);
	const cancelled = cancelledIds(sorted);
	// Each entry keeps its key so a later set can replace it in place.
	let entries: { key: string | null; text: string }[] = [];
	for (const r of sorted) {
		if (r.op === "revert" || cancelled.has(r.id)) continue;
		if (r.op === "append") {
			const key = r.key ?? null;
			const text = render(r);
			const at = key == null ? -1 : entries.findIndex((e) => e.key === key);
			if (at >= 0) entries[at] = { key, text };
			else entries.push({ key, text });
		} else {
			// write: the row's content replaces the whole file.
			const source = `(${r.project}, ${localDate(r.ts)})`;
			entries = r.content
				.split(/\r?\n/)
				.filter((l) => l.trim())
				.map((l) => ({ key: null, text: `${l} ${source}` }));
		}
	}
	return entries.map((e) => e.text);
}
