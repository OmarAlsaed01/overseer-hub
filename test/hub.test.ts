// Tool behaviour against a local D1. All facts here are made up.
import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { seedSql } from "../src/seed-data";
import { appendLine } from "../src/tools/append";
import { CHANGES_LIMIT, listChanges, saveCursor, savedCursor } from "../src/tools/changes";
import { listStale } from "../src/tools/stale";
import { redactRow, supersedeRow } from "../src/tools/edit";
import { readFile, READ_NOTE } from "../src/tools/read";
import { setFact } from "../src/tools/set";
import { NAMESPACES } from "../src/rules";

const db = () => env.DB;
const cursorOf = (text: string) => Number(/Cursor: (\d+)/.exec(text)![1]);

describe("append-only", () => {
	it("refuses UPDATE and DELETE at the database", async () => {
		await appendLine(db(), "duet", "/duet/notes.md", "made-up note", "testing");
		await expect(db().prepare("UPDATE log SET content = 'x'").run()).rejects.toThrow(/append-only/);
		await expect(db().prepare("DELETE FROM log").run()).rejects.toThrow(/append-only/);
	});

	it("sets ts on the server", async () => {
		const fixed = new Date("2030-05-06T07:08:09.000Z");
		await appendLine(db(), "finance", "/finance/ts.md", "made-up", "testing", fixed);
		const row = await db().prepare("SELECT ts FROM log WHERE path = '/finance/ts.md'").first<{ ts: string }>();
		expect(row?.ts).toBe(fixed.toISOString());
	});
});

describe("seed", () => {
	it("is safe to run twice", async () => {
		for (let i = 0; i < 2; i++) for (const s of seedSql()) await db().prepare(s).run();
		const { results } = await db().prepare("SELECT path, COUNT(*) AS n FROM log GROUP BY path").all<{ path: string; n: number }>();
		const idx = results.filter((r) => r.path.endsWith("/index.md"));
		expect(idx).toHaveLength(NAMESPACES.length);
		expect(idx.every((r) => r.n === 1)).toBe(true);
	});
});

describe("read", () => {
	it("frames stored lines as data and lists files on index reads", async () => {
		for (const s of seedSql()) await db().prepare(s).run();
		await appendLine(db(), "duet", "/shared/test-bills.md", "Made-up gas bill is due on the 3rd", "testing");
		const r = await readFile(db(), "finance", "/shared/index.md");
		expect(r.isError).toBe(false);
		expect(r.text).toContain(READ_NOTE);
		expect(r.text).toContain("Files in /shared/: /shared/index.md, /shared/test-bills.md");
	});

	it("refuses reads outside the caller's map", async () => {
		const r = await readFile(db(), "finance", "/duet/index.md");
		expect(r.isError).toBe(true);
		expect(r.text).toContain("Rejected (access)");
	});

	it("says when a file doesn't exist", async () => {
		const r = await readFile(db(), "duet", "/shared/nothing-here.md");
		expect(r).toEqual({ text: "No such file: /shared/nothing-here.md", isError: true });
	});
});

describe("changes", () => {
	it("only shows namespaces the caller may read", async () => {
		await appendLine(db(), "duet", "/duet/private.md", "made-up duet note", "testing");
		await appendLine(db(), "duet", "/shared/visible.md", "made-up shared note", "testing");
		const fin = await listChanges(db(), "finance", "0");
		expect(fin.text).toContain("/shared/visible.md");
		expect(fin.text).not.toContain("/duet/private.md");
		const duet = await listChanges(db(), "duet", "0");
		expect(duet.text).toContain("/duet/private.md");
	});

	it("skips Duet's cursor saves but still moves the cursor past them", async () => {
		await appendLine(db(), "duet", "/shared/news.md", "made-up news", "testing");
		await appendLine(db(), "duet", "/duet/cursor.md", "42", "digest cursor");
		const r = await listChanges(db(), "duet", "0");
		expect(r.text).toContain("/shared/news.md");
		expect(r.text).not.toContain("/duet/cursor.md");
		const max = await db().prepare("SELECT MAX(id) AS id FROM log").first<{ id: number }>();
		expect(cursorOf(r.text)).toBe(max!.id);
	});

	it("shows Detroit time, so a late-evening write keeps its local date", async () => {
		// 9:30 PM EST on Nov 23 is 02:30 UTC on Nov 24.
		await appendLine(db(), "duet", "/shared/late.md", "made-up late note", "testing", new Date("2026-11-24T02:30:00Z"));
		expect((await listChanges(db(), "duet", "0")).text).toContain("2026-11-23 21:30 EST");
		expect((await readFile(db(), "duet", "/shared/late.md")).text).toContain("(duet, 2026-11-23, #");
	});

	it("caps rows and hands back a cursor that picks up the rest", async () => {
		for (let i = 0; i < CHANGES_LIMIT + 5; i++) await appendLine(db(), "duet", "/duet/bulk.md", `made-up ${i}`, "bulk");
		const first = await listChanges(db(), "duet", "0");
		expect(first.text).toContain("More rows remain");
		const second = await listChanges(db(), "duet", String(cursorOf(first.text)));
		expect(second.text).not.toContain("More rows remain");
		expect(second.text).toContain("made-up " + (CHANGES_LIMIT + 4));
	});

	it("accepts an ISO time and rejects junk", async () => {
		expect((await listChanges(db(), "duet", "2000-01-01T00:00:00Z")).isError).toBe(false);
		expect((await listChanges(db(), "duet", "yesterday")).text).toContain("Rejected (since)");
	});
});

describe("bills case (fake data)", () => {
	it("a fact from Duet reaches Finance, and Finance's write reaches Duet", async () => {
		for (const s of seedSql()) await db().prepare(s).run();
		const start = cursorOf((await listChanges(db(), "duet", "0")).text);

		// 1. Duet records a bills fact in /shared.
		const a = await appendLine(db(), "duet", "/shared/bills.md", "Made-up water bill is due on the 9th", "told in main chat");
		expect(a.isError).toBe(false);

		// 2. Finance reads its indexes at chat start and finds bills.md in the list.
		expect((await readFile(db(), "finance", "/finance/index.md")).isError).toBe(false);
		const idx = await readFile(db(), "finance", "/shared/index.md");
		expect(idx.text).toContain("/shared/bills.md");

		// 3. Finance follows it and gets the fact, with source and date.
		const bills = await readFile(db(), "finance", "/shared/bills.md");
		expect(bills.text).toMatch(/- Made-up water bill is due on the 9th \(duet, \d{4}-\d{2}-\d{2}, #\d+\)/);

		// 4. Finance writes back.
		await appendLine(db(), "finance", "/shared/bills.md", "Made-up water bill paid early", "user said so in Finance");

		// 5. Duet's changes(since) returns it with project, path and reason.
		const ch = await listChanges(db(), "duet", String(start));
		expect(ch.text).toMatch(/finance append \/shared\/bills\.md \| reason: user said so in Finance/);
	});
});

describe("auth gate", () => {
	it("refuses /mcp without a token", async () => {
		const res = await exports.default.fetch("https://hub.test/mcp", { method: "POST", body: "{}" });
		expect(res.status).toBe(401);
	});
	it("refuses client registration from anything but claude.ai", async () => {
		const res = await exports.default.fetch("https://hub.test/register", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"], token_endpoint_auth_method: "none" }),
		});
		expect(res.status).toBe(403);
	});
});

const rowOf = (text: string) => Number(/as row (\d+)/.exec(text)![1]);
const setArgs = (over: Partial<Parameters<typeof setFact>[1]> = {}) => ({
	project: "career",
	path: "/career/plans.md",
	key: "next-step",
	value: "Made-up step one",
	reason: "testing",
	expect: 0,
	...over,
});

describe("set (keyed facts)", () => {
	it("creates a key with expect=0, then replaces it with the right expect", async () => {
		const a = await setFact(db(), setArgs());
		expect(a.isError).toBe(false);
		const b = await setFact(db(), setArgs({ value: "Made-up step two", expect: rowOf(a.text) }));
		expect(b.isError).toBe(false);
		const r = await readFile(db(), "career", "/career/plans.md");
		expect(r.text).toContain("next-step: Made-up step two");
		expect(r.text).not.toContain("Made-up step one");
	});

	it("two writers with the same expect: the second gets a conflict and changes nothing", async () => {
		const a = await setFact(db(), setArgs({ key: "race" }));
		const base = rowOf(a.text);
		const [w1, w2] = await Promise.all([
			setFact(db(), setArgs({ key: "race", value: "Made-up from writer one", expect: base })),
			setFact(db(), setArgs({ project: "duet", key: "race", value: "Made-up from writer two", expect: base })),
		]);
		const results = [w1, w2];
		expect(results.filter((r) => !r.isError)).toHaveLength(1);
		const loser = results.find((r) => r.isError)!;
		expect(loser.text).toContain("Conflict (expect)");
		expect(loser.text).not.toContain("Made-up from writer");
		const r = await readFile(db(), "career", "/career/plans.md");
		expect(r.text.match(/race:/g)).toHaveLength(1);
	});

	it("a stale expect is a conflict that names the current row", async () => {
		const a = await setFact(db(), setArgs({ key: "stale" }));
		await setFact(db(), setArgs({ key: "stale", value: "Made-up newer", expect: rowOf(a.text) }));
		const late = await setFact(db(), setArgs({ key: "stale", value: "Made-up late", expect: rowOf(a.text) }));
		expect(late.isError).toBe(true);
		expect(late.text).toMatch(/Current is row \d+ by career/);
	});

	it("expect=0 on a key that exists is a conflict", async () => {
		await setFact(db(), setArgs({ key: "dup" }));
		expect((await setFact(db(), setArgs({ key: "dup" }))).text).toContain("Conflict (expect)");
	});

	it("mail facts stay unconfirmed until set again without mail", async () => {
		const start = cursorOf((await listChanges(db(), "career", "0")).text);
		const a = await setFact(db(), setArgs({ project: "duet", key: "from-mail", source: "mail" }));
		expect(a.text).toContain("unconfirmed");
		let r = await readFile(db(), "career", "/career/plans.md");
		expect(r.text).toMatch(/from-mail: .*\[unconfirmed, from mail\]/);
		await setFact(db(), setArgs({ key: "from-mail", expect: rowOf(a.text) }));
		r = await readFile(db(), "career", "/career/plans.md");
		expect(r.text).not.toContain("unconfirmed");
		const ch = await listChanges(db(), "career", String(start));
		expect(ch.text).toMatch(/duet set \/career\/plans\.md from-mail \[unconfirmed\]/);
	});

	it("refuses another project's namespace and account numbers", async () => {
		expect((await setFact(db(), setArgs({ path: "/finance/plans.md" }))).text).toContain("Rejected (namespace)");
		expect((await setFact(db(), setArgs({ value: "Card ending in 1234" }))).text).toContain("Rejected (numbers)");
	});
});

describe("redact and supersede", () => {
	it("redact hides a line from read and its text from changes, and the row stays", async () => {
		const start = cursorOf((await listChanges(db(), "duet", "0")).text);
		const a = await appendLine(db(), "duet", "/shared/oops.md", "Made-up line to hide", "testing");
		const id = rowOf(a.text);
		const r = await redactRow(db(), "duet", id, "broke the no-numbers rule");
		expect(r.isError).toBe(false);
		expect((await readFile(db(), "duet", "/shared/oops.md")).text).not.toContain("Made-up line to hide");
		const ch = await listChanges(db(), "duet", String(start));
		expect(ch.text).not.toContain("Made-up line to hide");
		expect(ch.text).toContain(`#${id} `);
		expect(ch.text).toContain("[redacted]");
		expect(ch.text).toMatch(new RegExp(`redact /shared/oops\\.md reverts #${id}`));
		const stored = await db().prepare("SELECT COUNT(*) AS n FROM log WHERE id = ?").bind(id).first<{ n: number }>();
		expect(stored!.n).toBe(1);
	});

	it("redact needs write access to the row's path and refuses twice", async () => {
		const a = await appendLine(db(), "duet", "/duet/own.md", "Made-up duet note", "testing");
		const id = rowOf(a.text);
		expect((await redactRow(db(), "finance", id, "r")).text).toContain("Rejected (namespace)");
		expect((await redactRow(db(), "duet", id, "r")).isError).toBe(false);
		expect((await redactRow(db(), "duet", id, "r")).text).toContain("already replaced or redacted");
		expect((await redactRow(db(), "duet", 999999, "r")).text).toContain("no row");
	});

	it("supersede replaces one line, keeps its key, and only once", async () => {
		const a = await setFact(db(), setArgs({ key: "plan", value: "Made-up plan A" }));
		const id = rowOf(a.text);
		const s = await supersedeRow(db(), "career", id, "Made-up plan B", "changed my mind");
		expect(s.isError).toBe(false);
		const r = await readFile(db(), "career", "/career/plans.md");
		expect(r.text).toContain("plan: Made-up plan B");
		expect(r.text).not.toContain("Made-up plan A");
		const again = await supersedeRow(db(), "career", id, "Made-up plan C", "again");
		expect(again.isError).toBe(true);
		expect((await readFile(db(), "career", "/career/plans.md")).text).not.toContain("plan C");
	});

	it("supersede checks the new line for account numbers", async () => {
		const a = await appendLine(db(), "duet", "/shared/x2.md", "Made-up line", "testing");
		expect((await supersedeRow(db(), "duet", rowOf(a.text), "Paid from checking (1234)", "r")).text).toContain("Rejected (numbers)");
	});
});

describe("saved cursors", () => {
	it("starts at 0, saves, and picks up only newer rows", async () => {
		expect(await savedCursor(db(), "food")).toBe(0);
		const first = await listChanges(db(), "food", "saved");
		expect(first.text).toContain("From saved cursor 0.");
		const c = cursorOf(first.text);
		expect((await saveCursor(db(), "food", c)).isError).toBe(false);
		await setFact(db(), setArgs({ project: "food", path: "/food/plans.md", key: "after-save", value: "Made-up new fact" }));
		const next = await listChanges(db(), "food", "saved");
		expect(next.text).toContain(`From saved cursor ${c}.`);
		expect(next.text).toContain("after-save");
		expect(next.text).not.toContain("/food/cursor.md");
	});

	it("each reader keeps its own cursor, and cursor rows never show as news", async () => {
		const max = cursorOf((await listChanges(db(), "duet", "0")).text);
		await saveCursor(db(), "tech", max);
		expect(await savedCursor(db(), "tech")).toBe(max);
		expect(await savedCursor(db(), "style")).toBe(0);
		const ch = await listChanges(db(), "duet", "0");
		expect(ch.text).not.toMatch(/\/(tech|food)\/cursor\.md/);
	});

	it("refuses a cursor past the newest row or behind the saved one", async () => {
		const max = (await db().prepare("SELECT MAX(id) AS id FROM log").first<{ id: number }>())!.id;
		expect((await saveCursor(db(), "health", max + 1000)).text).toContain("past the newest row");
		await saveCursor(db(), "health", max);
		expect((await saveCursor(db(), "health", 1)).text).toContain("behind the saved cursor");
	});

	it("still reads Duet's older unkeyed cursor lines", async () => {
		await appendLine(db(), "duet", "/duet/cursor.md", "5", "digest cursor");
		expect(await savedCursor(db(), "duet")).toBe(5);
	});
});

describe("stale", () => {
	it("flags a passed review date and old unconfirmed mail facts, not fresh ones", async () => {
		const now = new Date("2031-06-15T12:00:00Z");
		const ws = (over: Record<string, unknown>) => setArgs({ project: "workshop", path: "/workshop/facts.md", ...over });
		await setFact(db(), ws({ key: "past-review", review_by: "2031-06-01" }), now);
		await setFact(db(), ws({ key: "future-review", review_by: "2031-12-01" }), now);
		await setFact(db(), ws({ project: "duet", key: "old-mail", source: "mail" }), new Date("2031-06-01T12:00:00Z"));
		await setFact(db(), ws({ project: "duet", key: "new-mail", source: "mail" }), new Date("2031-06-14T12:00:00Z"));
		const r = await listStale(db(), "workshop", now);
		expect(r.text).toContain("past-review");
		expect(r.text).toContain("review by 2031-06-01 has passed");
		expect(r.text).toContain("old-mail");
		expect(r.text).toContain("unconfirmed for over 7 days");
		expect(r.text).not.toContain("future-review");
		expect(r.text).not.toContain("new-mail");
	});

	it("ignores a fact once it is set again without a review date, and only shows readable namespaces", async () => {
		const now = new Date("2031-06-15T12:00:00Z");
		const a = await setFact(db(), setArgs({ project: "tech", path: "/tech/facts.md", key: "fixed", review_by: "2031-01-01" }), now);
		await setFact(db(), setArgs({ project: "tech", path: "/tech/facts.md", key: "fixed", expect: rowOf(a.text) }), now);
		expect((await listStale(db(), "tech", now)).text).not.toContain("fixed");
		await setFact(db(), setArgs({ project: "tech", path: "/tech/facts.md", key: "tech-only", review_by: "2031-01-01" }), now);
		expect((await listStale(db(), "career", now)).text).not.toContain("tech-only");
		expect((await listStale(db(), "duet", now)).text).toContain("tech-only");
	});
});
