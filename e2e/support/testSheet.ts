import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

// Builds the legacy candidate sheet (.xlsx) the import accepts (admin CandidateImportDialog accepts
// .xlsx only). Headers are the importer's own (src/services/candidateImportSourceMapping.js):
//   required: PASSPORT NUMBER, SURNAME, OTHER NAME, JOB ROLE
//   used here: NIC NUMBER, OFFICER, VISA STATUS
// Every value is throwaway and unique per run:
//   passport  N9 + 5 run digits + row digit (P/N + 7 digits, the registration format: no LEGACY_PASSPORT_FORMAT warning)
//   NIC       1900 + 7 run digits + row digit (12 digits; birth year 1900 marks it as fake)
//   names     SURNAME "E2ETEST", OTHER NAME "Zz Run<run> <key>" (searchable by the run tag)
// exceljs is not a dependency of e2e/: it is loaded from the admin app's install (admin/node_modules).

const require = createRequire(import.meta.url);

export type ExpectedView = "COMPLETED" | "UNALLOCATED" | "ALLOCATED";

export type TestRow = {
    key: string; // a..g
    label: string;
    passport: string;
    nic: string;
    surname: string;
    otherNames: string;
    officer: string;
    visaStatus: string;
    expected: ExpectedView;
};

export type TestSheet = {
    runTag: string;
    fileName: string;
    unmatchedOfficer: string;
    rows: TestRow[];
};

// The few exceljs members used here (exceljs is not installed in e2e/, so its types are not either).
type Worksheet = { addRow(values: unknown[]): unknown; getColumn(index: number): { numFmt: string } };
type ExcelJsModule = { Workbook: new () => { addWorksheet(name: string): Worksheet; xlsx: { writeFile(path: string): Promise<void> } } };

function loadExcelJs(): ExcelJsModule {
    const candidates = ["exceljs", "../../node_modules/exceljs", "../../admin/node_modules/exceljs"];
    for (const id of candidates) {
        try {
            return require(id);
        } catch {
            // try the next location
        }
    }
    throw new Error("exceljs was not found. Run `npm run admin:install` in the repository root (admin/node_modules/exceljs).");
}

// selfOfficer: the signed-in user's first name, for row g (allocated on import), or null to leave g out.
export function buildTestSheet({ now = Date.now(), selfOfficer }: { now?: number; selfOfficer: string | null }): TestSheet {
    const seconds = Math.floor(now / 1000);
    const run5 = String(seconds % 100_000).padStart(5, "0");
    const run7 = String(seconds % 10_000_000).padStart(7, "0");
    const runTag = `${seconds}`;
    const unmatchedOfficer = `Zzunmatched${runTag}`;

    const spec: { key: string; label: string; officer: string; visaStatus: string; expected: ExpectedView }[] = [
        { key: "a", label: "Cancelled", officer: "", visaStatus: "Cancelled", expected: "COMPLETED" },
        { key: "b", label: "departed (trailing space)", officer: "", visaStatus: "departed ", expected: "COMPLETED" },
        { key: "c", label: "REJECTED", officer: "", visaStatus: "REJECTED", expected: "COMPLETED" },
        { key: "d", label: "blank status", officer: "", visaStatus: "", expected: "UNALLOCATED" },
        { key: "e", label: "unmatched officer, Not Submit", officer: unmatchedOfficer, visaStatus: "Not Submit", expected: "UNALLOCATED" },
        { key: "f", label: "Departed + unmatched officer", officer: unmatchedOfficer, visaStatus: "Departed", expected: "COMPLETED" },
    ];
    if (selfOfficer) spec.push({ key: "g", label: "officer = signed-in user", officer: selfOfficer, visaStatus: "", expected: "ALLOCATED" });

    const rows: TestRow[] = spec.map((s, index) => ({
        ...s,
        passport: `N9${run5}${index}`,
        nic: `1900${run7}${index}`,
        surname: "E2ETEST",
        otherNames: `Zz Run${runTag} ${s.key.toUpperCase()}`,
    }));
    return { runTag, fileName: `e2e-import-${runTag}.xlsx`, unmatchedOfficer, rows };
}

export async function writeTestSheet(sheet: TestSheet, jobRole: string, path: string): Promise<void> {
    const ExcelJS = loadExcelJs();
    const workbook = new ExcelJS.Workbook();
    const ws = workbook.addWorksheet("Candidates");
    ws.addRow(["PASSPORT NUMBER", "NIC NUMBER", "SURNAME", "OTHER NAME", "JOB ROLE", "OFFICER", "VISA STATUS"]);
    for (const r of sheet.rows) ws.addRow([r.passport, r.nic, r.surname, r.otherNames, jobRole, r.officer, r.visaStatus]);
    // Text cells, so Excel-style number guessing never changes a NIC.
    ws.getColumn(2).numFmt = "@";
    mkdirSync(dirname(path), { recursive: true });
    await workbook.xlsx.writeFile(path);
}
