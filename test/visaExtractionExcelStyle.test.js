// Formatting of the Visa Submission Excel files (visaExtractionExcel.js): styles on new files and appended rows.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";

import {
    CANDIDATE_DETAILS_HEADERS, EXTRA_DETAILS_HEADERS, EXCEL_STYLE, upsertCandidateDetails, upsertExtraDetails,
} from "../src/services/visaExtractionExcel.js";

const person = (n, firstName = "Kamal Perera Long Name") => ({ passportId: `P000010${n}`, firstName, otherName: "Silva Fernando", additionalDetails: null });
const load = async (buffer) => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    return workbook.worksheets[0];
};
const BLACK = { style: "thin", color: { argb: "FF000000" } };

function assertBox(cell) {
    for (const side of ["top", "left", "bottom", "right"]) assert.deepEqual(cell.border[side], BLACK, `${cell.address} ${side}`);
}
function assertCentered(cell) {
    assert.deepEqual([cell.alignment.horizontal, cell.alignment.vertical, cell.alignment.wrapText], ["center", "middle", true], cell.address);
}
function assertDataRow(sheet, r, columns) {
    for (let c = 1; c <= columns; c += 1) {
        const cell = sheet.getCell(r, c);
        assertBox(cell);
        assertCentered(cell);
        assert.deepEqual([cell.font.name, cell.font.size], ["Calibri", 11]);
    }
    assert.ok(sheet.getRow(r).height >= 40 && sheet.getRow(r).height <= 50, `row ${r} height`);
}

describe("Candidate_Details formatting", () => {
    test("new file: header, widths, freeze, data rows, print setup", async () => {
        const sheet = await load(await upsertCandidateDetails(null, [person(1), person(2)]));
        assert.deepEqual(sheet.getRow(1).values.slice(1), [...CANDIDATE_DETAILS_HEADERS]);
        for (let c = 1; c <= 4; c += 1) {
            const h = sheet.getCell(1, c);
            assert.equal(h.fill.fgColor.argb, "FFD9D9D9");
            assert.equal(h.font.bold, true);
            assert.equal(h.font.color.argb, "FF000000");
            assertBox(h);
            assertCentered(h);
        }
        assert.deepEqual([1, 2, 3, 4].map((c) => sheet.getColumn(c).width), [22, 40, 20, 16]);
        assert.deepEqual([sheet.views[0].state, sheet.views[0].ySplit], ["frozen", 1]);
        assert.deepEqual([sheet.pageSetup.orientation, sheet.pageSetup.fitToWidth, sheet.pageSetup.fitToHeight], ["landscape", 1, 0]);
        assertDataRow(sheet, 2, 4);
        assertDataRow(sheet, 3, 4);
        assert.ok([null, ""].includes(sheet.getCell(2, 4).value), "Profession stays empty");
    });

    test("append: new rows carry the same style", async () => {
        const first = await upsertCandidateDetails(null, [person(1)]);
        const sheet = await load(await upsertCandidateDetails(first, [person(2), person(3)]));
        assert.deepEqual([2, 3, 4].map((r) => sheet.getCell(r, 3).value), ["P0000101", "P0000102", "P0000103"]);
        for (const r of [2, 3, 4]) assertDataRow(sheet, r, 4);
        assert.equal(sheet.getCell(1, 1).fill.fgColor.argb, "FFD9D9D9");
    });
});

describe("Extra_Details formatting", () => {
    test("new file: title merge, header, widths, freeze, data rows", async () => {
        const sheet = await load(await upsertExtraDetails(null, { clientName: "Acme", primaryTrade: "Mason", candidates: [person(1), person(2)] }));
        const title = sheet.getCell(1, 1);
        assert.equal(title.value, "EXTRA DETAIL FOR (Acme)");
        assert.ok(sheet.getCell(1, 11).isMerged && sheet.getCell(1, 11).master.address === "A1");
        assert.deepEqual([title.font.bold, title.font.size, title.font.color.argb, title.fill.fgColor.argb], [true, 16, "FF000000", "FFFFC000"]);
        assertCentered(title);
        assert.deepEqual(sheet.getRow(2).values.slice(1), [...EXTRA_DETAILS_HEADERS]);
        for (let c = 1; c <= 11; c += 1) {
            const h = sheet.getCell(2, c);
            assert.deepEqual([h.font.bold, h.font.color.argb, h.fill.fgColor.argb], [true, "FFFFFFFF", "FF1F4E78"]);
            assertBox(h);
            assertCentered(h);
        }
        assert.equal(sheet.getRow(2).height, 45);
        assert.deepEqual(Array.from({ length: 11 }, (_, i) => sheet.getColumn(i + 1).width), [10, 9.01, 22, 38, 18, 18, 16, 20, 9.01, 9.01, 9.01]);
        assert.deepEqual([sheet.views[0].state, sheet.views[0].ySplit], ["frozen", 2]);
        assert.deepEqual([sheet.pageSetup.orientation, sheet.pageSetup.fitToWidth], ["landscape", 1]);
        assertDataRow(sheet, 3, 11);
        assertDataRow(sheet, 4, 11);
    });

    test("append: same style, Running No. continues, title merged once", async () => {
        const args = { clientName: "Acme", primaryTrade: "Mason" };
        const first = await upsertExtraDetails(null, { ...args, candidates: [person(1), person(2)] });
        const sheet = await load(await upsertExtraDetails(first, { ...args, candidates: [person(3)] }));
        assert.deepEqual([3, 4, 5].map((r) => sheet.getCell(r, 2).value), [1, 2, 3]);
        assertDataRow(sheet, 5, 11);
        assert.equal(sheet.getCell(1, 1).value, "EXTRA DETAIL FOR (Acme)");
        assert.equal(Object.keys(sheet.model.merges ?? {}).length || sheet.model.merges.length, 1);
        assert.equal(sheet.getCell(1, 1).fill.fgColor.argb, "FFFFC000");
    });

    test("append to a legacy (old style) file refreshes header and styles new rows", async () => {
        const legacy = new ExcelJS.Workbook();
        const ws = legacy.addWorksheet("Extra Details");
        ws.mergeCells(1, 1, 1, 11);
        ws.getCell(1, 1).value = "EXTRA DETAIL FOR (Acme)";
        ws.getCell(1, 1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFF00" } };
        ws.getRow(2).values = [...EXTRA_DETAILS_HEADERS];
        ws.getRow(3).values = ["", 7, "Old", "Row", "Mason", "", "P0009999"];
        const sheet = await load(await upsertExtraDetails(Buffer.from(await legacy.xlsx.writeBuffer()), { clientName: "Acme", primaryTrade: "Mason", candidates: [person(1)] }));
        assert.deepEqual([3, 4].map((r) => sheet.getCell(r, 2).value), [7, 8]);
        assert.equal(sheet.getCell(1, 1).fill.fgColor.argb, "FFFFC000");
        assert.equal(sheet.getCell(2, 1).fill.fgColor.argb, "FF1F4E78");
        assert.equal(sheet.getCell(3, 3).border?.top, undefined, "old rows untouched");
        assertDataRow(sheet, 4, 11);
    });
});

test("style config is centralized and frozen", () => {
    assert.ok(Object.isFrozen(EXCEL_STYLE));
});
