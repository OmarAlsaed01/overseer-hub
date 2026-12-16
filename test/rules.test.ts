import { describe, expect, it } from "vitest";
import { checkAppend, checkRead, checkSet, findAccountNumber, MAX_LINE, NAMESPACES } from "../src/rules";
import { fold, type LogRow } from "../src/fold";

const ok = (c: { ok: boolean }) => expect(c.ok).toBe(true);
const rejected = (c: { ok: boolean; error?: string }, rule: string) => {
	expect(c.ok).toBe(false);
	expect((c as { error: string }).error).toContain(`Rejected (${rule})`);
};

describe("write rules", () => {
	it("accepts a valid append", () => ok(checkAppend("finance", "/shared/test-bills.md", "A made-up line", "testing")));
	it("1. rejects an unknown project", () => rejected(checkAppend("nobody", "/shared/x.md", "l", "r"), "project"));
	it("2. rejects a blank reason", () => rejected(checkAppend("finance", "/shared/x.md", "l", "   "), "reason"));
	it("3. rejects a bad path shape", () => {
		rejected(checkAppend("finance", "/shared/Bills.md", "l", "r"), "path");
		rejected(checkAppend("finance", "shared/x.md", "l", "r"), "path");
		rejected(checkAppend("finance", "/shared/x.txt", "l", "r"), "path");
		rejected(checkAppend("finance", "/shared/a/b.md", "l", "r"), "path");
	});
	it("3. rejects an unknown namespace", () => rejected(checkAppend("finance", "/nope/x.md", "l", "r"), "path"));
	it("4. rejects writes outside own namespace and /shared", () => {
		rejected(checkAppend("career", "/finance/x.md", "l", "r"), "namespace");
		rejected(checkAppend("finance", "/duet/x.md", "l", "r"), "namespace");
		ok(checkAppend("duet", "/duet/x.md", "l", "r"));
	});
	it("5. rejects blank, multi-line or too-long lines", () => {
		rejected(checkAppend("finance", "/finance/x.md", "  ", "r"), "line");
		rejected(checkAppend("finance", "/finance/x.md", "one\ntwo", "r"), "line");
		rejected(checkAppend("finance", "/finance/x.md", "x".repeat(MAX_LINE + 1), "r"), "line");
		ok(checkAppend("finance", "/finance/x.md", "x".repeat(MAX_LINE), "r"));
	});
	it("never echoes the line in an error", () => {
		const c = checkAppend("career", "/finance/x.md", "SECRET-LOOKING-LINE", "r");
		expect(JSON.stringify(c)).not.toContain("SECRET-LOOKING-LINE");
	});
});

describe("read map", () => {
	it("finance reads finance and shared only", () => {
		ok(checkRead("finance", "/finance/index.md"));
		ok(checkRead("finance", "/shared/index.md"));
		rejected(checkRead("finance", "/duet/index.md"), "access");
	});
	it("duet reads every namespace", () => {
		for (const ns of NAMESPACES) ok(checkRead("duet", `/${ns}/index.md`));
	});
	it("a project reads its own namespace and shared, not another project's", () => {
		ok(checkRead("career", "/career/index.md"));
		ok(checkRead("career", "/shared/index.md"));
		rejected(checkRead("career", "/finance/index.md"), "access");
	});
});

describe("fold", () => {
	const row = (id: number, op: LogRow["op"], content: string, reverts: number | null = null): LogRow => ({
		id, ts: "2026-01-02T15:04:05.000Z", project: "duet", path: "/shared/x.md", op, content, reason: "r", reverts,
	});
	it("renders appends with source, date and row", () => {
		expect(fold([row(1, "append", "First")])).toEqual(["- First (duet, 2026-01-02, #1)"]);
	});
	it("drops a reverted row", () => {
		expect(fold([row(1, "append", "A"), row(2, "append", "B"), row(3, "revert", "", 1)])).toEqual(["- B (duet, 2026-01-02, #2)"]);
	});
	it("a newer value for a key replaces the old one in place", () => {
		const k = (id: number, key: string, v: string): LogRow => ({ ...row(id, "append", v), key });
		expect(fold([k(1, "rent", "old"), row(2, "append", "note"), k(3, "rent", "new")])).toEqual([
			"- rent: new (duet, 2026-01-02, #3)",
			"- note (duet, 2026-01-02, #2)",
		]);
	});
	it("reverting the newest value brings back the one before", () => {
		const k = (id: number, v: string): LogRow => ({ ...row(id, "append", v), key: "rent" });
		expect(fold([k(1, "old"), k(2, "new"), row(3, "revert", "", 2)])).toEqual(["- rent: old (duet, 2026-01-02, #1)"]);
	});
	it("tags unconfirmed mail facts and review dates", () => {
		const r: LogRow = { ...row(1, "append", "v"), key: "k", source: "mail", status: "unconfirmed", review_by: "2027-01-31" };
		expect(fold([r])).toEqual(["- k: v [unconfirmed, from mail; review by 2027-01-31] (duet, 2026-01-02, #1)"]);
	});
	it("write resets the file", () => {
		expect(fold([row(1, "append", "A"), row(2, "write", "X\nY")])).toEqual(["X (duet, 2026-01-02)", "Y (duet, 2026-01-02)"]);
	});
});

describe("account numbers", () => {
	// All numbers here are made up.
	const blocked = [
		"Paid from checking (1234)",
		"Card ending in 9876",
		"card ending with 4321",
		"last four 5555",
		"Visa ****4242",
		"acct #0042",
		"4111 1111 1111 1111",
		"routing 021000021",
	];
	const allowed = [
		"Made-up rent ~$900 paid Mar 3, 2031",
		"Lease ends in 2031",
		"Autopay on 2031-03-09 for $123.45",
		"Card autopay Apr 7, 2031 for $2,345.67",
		"Statement closes the 20th",
		"Phone bill split, about $40",
	];
	for (const t of blocked) it(`blocks: ${t}`, () => expect(findAccountNumber(t)).not.toBeNull());
	for (const t of allowed) it(`allows: ${t}`, () => expect(findAccountNumber(t)).toBeNull());

	it("append rejects it by rule name and never echoes the line", () => {
		const c = checkAppend("finance", "/finance/x.md", "Paid from checking (1234)", "r");
		rejected(c, "numbers");
		expect(JSON.stringify(c)).not.toContain("1234");
	});
	it("checks the reason too", () => rejected(checkAppend("finance", "/finance/x.md", "ok line", "card ending in 1234"), "numbers"));
});

describe("set rules", () => {
	const base = { project: "career", path: "/career/plans.md", key: "next-step", value: "Made-up value", reason: "r" };
	it("accepts a valid set", () => ok(checkSet(base)));
	it("rejects a bad key", () => {
		rejected(checkSet({ ...base, key: "Next Step" }), "key");
		rejected(checkSet({ ...base, key: "" }), "key");
		rejected(checkSet({ ...base, key: "x".repeat(81) }), "key");
	});
	it("rejects another project's namespace", () => rejected(checkSet({ ...base, path: "/finance/plans.md" }), "namespace"));
	it("lets duet write any namespace", () => ok(checkSet({ ...base, project: "duet", path: "/finance/plans.md" })));
	it("rejects index.md as a target", () => rejected(checkSet({ ...base, path: "/career/index.md" }), "path"));
	it("rejects an unknown source", () => rejected(checkSet({ ...base, source: "rumor" }), "source"));
	it("checks review_by", () => {
		ok(checkSet({ ...base, review_by: "2027-01-31" }));
		rejected(checkSet({ ...base, review_by: "next week" }), "review_by");
	});
	it("rejects account numbers in the value", () => rejected(checkSet({ ...base, value: "Card ending in 1234" }), "numbers"));
});
