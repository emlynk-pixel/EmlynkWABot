// Visa Submission Phase 2: the two Excel files of a Job in VISA SUBMISSION/{date}/{JobCode}/, named after its
// Client (visaExtractionService.js writes them under the per-(date, Job) lock; the folder migration script
// rebuilds them from the extraction records with these same functions):
//   Candidate_Details_{Client}.xlsx  First name | Last name | Passport number | Profession
//   Extra_Details_{Client}.xlsx      a title row, then the eleven columns of EXTRA_DETAILS_HEADERS
// Each run adds its candidates in extraction order; a passport number that already has a row (the same
// day's re-extraction after a re-upload) has that row updated instead, so a retried or repeated batch
// never duplicates a row. Every text cell passes spreadsheetSafe (no formula injection).

import { spreadsheetSafe } from "./auditLogExportWriters.js";
import { codeOf, labelOf } from "./englishKnowledgeLevels.js";

// The ENGLISH 6..10 label of a stored English Knowledge code (or label); blank when none. Same output as before.
const mapEnglishKnowledge = (raw) => labelOf(codeOf(raw));

export const CANDIDATE_DETAILS_HEADERS = Object.freeze(["First name", "Last name", "Passport number", "Profession"]);
export const EXTRA_DETAILS_HEADERS = Object.freeze([
    "GROUP",
    "Running No.",
    "Candidate's First Name",
    "Candidate's Last Name",
    "Primary Trade מקצוע ראשי",
    "Secondary Trade מקצוע משני / Soft skill",
    "PP No.",
    "Communication Skills ידע אנגלית-רמת תקשורת",
    "cloths size",
    "Pant size",
    "Shoe size",
]);
export const extraDetailsTitle = (clientName) => `EXTRA DETAIL FOR (${clientName})`;

// Columns (1-based) the rows are keyed and numbered by.
const CANDIDATE_PASSPORT_COLUMN = 3;
const EXTRA_RUNNING_COLUMN = 2;
const EXTRA_PASSPORT_COLUMN = 7;
const CANDIDATE_FIRST_ROW = 2;
const EXTRA_FIRST_ROW = 3;

// Every style of the two files lives here (formatting only; headers, columns and data are defined above).
const THIN_BLACK = { style: "thin", color: { argb: "FF000000" } };
const solid = (argb) => ({ type: "pattern", pattern: "solid", fgColor: { argb } });
export const EXCEL_STYLE = Object.freeze({
    border: { top: THIN_BLACK, left: THIN_BLACK, bottom: THIN_BLACK, right: THIN_BLACK },
    alignment: { horizontal: "center", vertical: "middle", wrapText: true },
    dataFont: { name: "Calibri", size: 11 },
    dataRowHeight: 45,
    candidate: {
        widths: [22, 40, 20, 16],
        headerFont: { name: "Calibri", size: 11, bold: true, color: { argb: "FF000000" } },
        headerFill: solid("FFD9D9D9"),
        headerRowHeight: 30,
        frozenRows: 1,
    },
    extra: {
        // 9.01 = "9": exceljs drops a width equal to its default (9), which would leave the column un-sized.
        widths: [10, 9.01, 22, 38, 18, 18, 16, 20, 9.01, 9.01, 9.01],
        titleFont: { name: "Calibri", size: 16, bold: true, color: { argb: "FF000000" } },
        titleFill: solid("FFFFC000"),
        titleRowHeight: 30,
        headerFont: { name: "Calibri", size: 11, bold: true, color: { argb: "FFFFFFFF" } },
        headerFill: solid("FF1F4E78"),
        headerRowHeight: 45,
        frozenRows: 2,
    },
    page: { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
});

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());
const cell = (value) => spreadsheetSafe(text(value));

// "Can Read Drawings: Yes, Team Leading: Yes, Languages: …", only the parts that are recorded.
export function softSkillsOf(details) {
    const parts = [];
    if (details?.canReadDrawings === true) parts.push("Can Read Drawings: Yes");
    if (details?.teamLeadingSkills === true) parts.push("Team Leading: Yes");
    if (text(details?.otherLanguages)) parts.push(`Languages: ${text(details.otherLanguages)}`);
    return parts.join(", ");
}

// candidate: { passportId, firstName, otherName, additionalDetails (or null) }; Last name is other_name.
export const candidateDetailsValues = (candidate) => [cell(candidate.firstName), cell(candidate.otherName), cell(candidate.passportId), ""];

// The Extra Details values except Running No. (column 2, set when the row is written).
export function extraDetailsValues(candidate, primaryTrade) {
    const details = candidate.additionalDetails ?? null;
    return [
        "",
        null,
        cell(candidate.firstName),
        cell(candidate.otherName),
        cell(primaryTrade),
        cell(softSkillsOf(details)),
        cell(candidate.passportId),
        cell(mapEnglishKnowledge(details?.englishKnowledge ?? null)),
        cell(details?.tshirtSize),
        cell(details?.pantSize),
        cell(details?.shoeSize),
    ];
}

const loadExcel = async () => (await import("exceljs")).default;

// A cell's text as a row key (a guarded value's leading apostrophe ignored).
const keyOf = (value) => text(value?.text ?? value).replace(/^'/, "").toUpperCase();

// Row numbers of the data rows by passport number, and the last used row.
function indexRows(sheet, firstRow, passportColumn) {
    const byPassport = new Map();
    let lastRow = firstRow - 1;
    for (let r = firstRow; r <= sheet.rowCount; r += 1) {
        const row = sheet.getRow(r);
        if (!row.hasValues) continue;
        lastRow = r;
        const key = keyOf(row.getCell(passportColumn));
        if (key && !byPassport.has(key)) byPassport.set(key, r);
    }
    return { byPassport, lastRow };
}

// Writes values onto a row; on an existing row the columns in `keep` are left as they are.
function writeRow(row, values, keep = []) {
    values.forEach((value, index) => {
        const column = index + 1;
        if (keep.includes(column) || value === null) return;
        row.getCell(column).value = value;
    });
}

function styleCells(row, columns, { font, fill }) {
    for (let c = 1; c <= columns; c += 1) {
        const target = row.getCell(c);
        target.font = font;
        if (fill) target.fill = fill;
        target.border = EXCEL_STYLE.border;
        target.alignment = EXCEL_STYLE.alignment;
    }
}

// New rows (and rewritten ones) get the data style; the height is only set, never shrunk below it.
function styleDataRow(row, columns) {
    styleCells(row, columns, { font: EXCEL_STYLE.dataFont });
    row.height = EXCEL_STYLE.dataRowHeight;
}

function styleCandidateHeader(sheet) {
    const { candidate } = EXCEL_STYLE;
    const header = sheet.getRow(1);
    styleCells(header, CANDIDATE_DETAILS_HEADERS.length, { font: candidate.headerFont, fill: candidate.headerFill });
    header.height = candidate.headerRowHeight;
}

function styleExtraTitleAndHeader(sheet) {
    const { extra } = EXCEL_STYLE;
    const lastColumn = EXTRA_DETAILS_HEADERS.length;
    const titleRow = sheet.getRow(1);
    // Cells of a merged range follow the master cell; style every one so the border closes around the merge.
    styleCells(titleRow, lastColumn, { font: extra.titleFont, fill: extra.titleFill });
    titleRow.height = extra.titleRowHeight;
    const header = sheet.getRow(2);
    styleCells(header, lastColumn, { font: extra.headerFont, fill: extra.headerFill });
    header.height = extra.headerRowHeight;
}

function applyPageSetup(sheet, frozenRows) {
    sheet.views = [{ state: "frozen", ySplit: frozenRows }];
    sheet.pageSetup = { ...sheet.pageSetup, ...EXCEL_STYLE.page };
}

function newCandidateDetailsBook(ExcelJS) {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Candidate Details");
    sheet.columns = EXCEL_STYLE.candidate.widths.map((width) => ({ width }));
    sheet.getRow(1).values = [...CANDIDATE_DETAILS_HEADERS];
    styleCandidateHeader(sheet);
    applyPageSetup(sheet, EXCEL_STYLE.candidate.frozenRows);
    return workbook;
}

function newExtraDetailsBook(ExcelJS, clientName) {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Extra Details");
    sheet.columns = EXCEL_STYLE.extra.widths.map((width) => ({ width }));
    sheet.mergeCells(1, 1, 1, EXTRA_DETAILS_HEADERS.length);
    sheet.getCell(1, 1).value = spreadsheetSafe(extraDetailsTitle(clientName));
    sheet.getRow(2).values = [...EXTRA_DETAILS_HEADERS];
    styleExtraTitleAndHeader(sheet);
    applyPageSetup(sheet, EXCEL_STYLE.extra.frozenRows);
    return workbook;
}

async function workbookFrom(ExcelJS, existing, create) {
    if (!existing) return create();
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(existing);
    if (!workbook.worksheets[0]) throw new Error("The stored workbook has no worksheet");
    return workbook;
}

// existing: the stored file (Buffer) or null for a new one. Returns the new file's Buffer.
export async function upsertCandidateDetails(existing, candidates) {
    const ExcelJS = await loadExcel();
    const workbook = await workbookFrom(ExcelJS, existing, () => newCandidateDetailsBook(ExcelJS));
    const sheet = workbook.worksheets[0];
    if (existing) styleCandidateHeader(sheet); // header refreshed on append; values untouched
    const { byPassport, lastRow } = indexRows(sheet, CANDIDATE_FIRST_ROW, CANDIDATE_PASSPORT_COLUMN);
    let next = lastRow + 1;
    for (const candidate of candidates) {
        const key = keyOf(candidate.passportId);
        const at = byPassport.get(key);
        const values = candidateDetailsValues(candidate);
        if (at) {
            // Profession is left as it is on an existing row.
            writeRow(sheet.getRow(at), values, [4]);
            styleDataRow(sheet.getRow(at), CANDIDATE_DETAILS_HEADERS.length);
        } else {
            writeRow(sheet.getRow(next), values);
            styleDataRow(sheet.getRow(next), CANDIDATE_DETAILS_HEADERS.length);
            byPassport.set(key, next);
            next += 1;
        }
    }
    return Buffer.from(await workbook.xlsx.writeBuffer());
}

// Running No. continues from the highest number already in the file; an updated row keeps its
// number and GROUP.
export async function upsertExtraDetails(existing, { clientName, primaryTrade, candidates }) {
    const ExcelJS = await loadExcel();
    const workbook = await workbookFrom(ExcelJS, existing, () => newExtraDetailsBook(ExcelJS, clientName));
    const sheet = workbook.worksheets[0];
    // Title/header refreshed on append; the existing title merge is kept as it is, never merged twice.
    if (existing) {
        if (!sheet.getCell(1, 1).isMerged) sheet.mergeCells(1, 1, 1, EXTRA_DETAILS_HEADERS.length);
        styleExtraTitleAndHeader(sheet);
    }
    const { byPassport, lastRow } = indexRows(sheet, EXTRA_FIRST_ROW, EXTRA_PASSPORT_COLUMN);
    let running = 0;
    for (let r = EXTRA_FIRST_ROW; r <= lastRow; r += 1) {
        const value = Number(sheet.getRow(r).getCell(EXTRA_RUNNING_COLUMN).value);
        if (Number.isFinite(value) && value > running) running = value;
    }
    let next = lastRow + 1;
    for (const candidate of candidates) {
        const key = keyOf(candidate.passportId);
        const at = byPassport.get(key);
        const values = extraDetailsValues(candidate, primaryTrade);
        if (at) {
            writeRow(sheet.getRow(at), values, [1, EXTRA_RUNNING_COLUMN]);
            styleDataRow(sheet.getRow(at), EXTRA_DETAILS_HEADERS.length);
        } else {
            running += 1;
            values[EXTRA_RUNNING_COLUMN - 1] = running;
            const row = sheet.getRow(next);
            writeRow(row, values);
            styleDataRow(row, EXTRA_DETAILS_HEADERS.length);
            byPassport.set(key, next);
            next += 1;
        }
    }
    return Buffer.from(await workbook.xlsx.writeBuffer());
}

export const XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
