import crypto from "node:crypto";

import { ROLES } from "../middleware/requireRole.js";
import { USER_STATUS } from "../middleware/requireActiveUser.js";
import {
    automaticStageMissing,
    CandidateError,
    candidateSearchWhere,
    candidateSummary,
    candidateWorkflowStatuses,
    CANDIDATE_LIST_PAGE_SIZE,
    listPagination,
    pageCandidates,
    stageList,
    WORKFLOW_STATUS_SELECT,
} from "./candidateService.js";
import { andWhere } from "./candidateAccess.js";
import { notCompletedPlacementWhere } from "./candidateWorkflowStatus.js";
import { candidateFilterWhere, parseCandidateFilters, queryValue, STAGE_FILTERS, workAllocationViewWhere } from "./candidateListFilters.js";
import { notifyCandidatesAllocated } from "./notificationEvents.js";

export { MAX_DERIVED_FILTER_CANDIDATES } from "./candidateService.js";

// Work Allocation (Admin > Work Allocation; ADMIN and TEAM_LEAD, checked
// by the routes). Which Analyst each candidate is assigned to:
// public.candidate_allocation, one row per allocated candidate (no row:
// unallocated). Every change is in audit_logs:
//   ASSIGN_CANDIDATE     unallocated -> Analyst
//   REASSIGN_CANDIDATE   Analyst A -> Analyst B
//   UNASSIGN_CANDIDATE   Analyst -> unallocated
// The Analyst's access follows the row on every request (candidateAccess.js).
// The bulk import also allocates and reassigns, to the sheet's OFFICER, who may hold any role
// (allocateImportedCandidates, reassignImportedCandidates). Such a holder is listed with the unavailable
// Analysts here, so their candidates can still be found and moved.
//
// Who may RECEIVE candidates (allocationTargetRoles): ACTIVE Analysts and ACTIVE Team Leads, whoever is
// allocating (an ADMIN / the OWNER or a Team Lead; a Team Lead may also allocate to themselves). Never
// any other role (Registration Desk, Job Handler, Admin, Owner, a retired Manager...). One owner per
// candidate (candidate_allocation.passport_id is the key). Allocating to a Team Lead changes no access:
// a Team Lead sees every candidate (candidateAccess.js); the allocation is their "My allocated" list.
const ADMIN_TARGET_ROLES = Object.freeze([ROLES.ANALYST, ROLES.TEAM_LEAD]);
export const allocationTargetRoles = () => ADMIN_TARGET_ROLES;

export const ALLOCATION_AUDIT_ACTION = Object.freeze({
    ASSIGN: "ASSIGN_CANDIDATE",
    REASSIGN: "REASSIGN_CANDIDATE",
    UNASSIGN: "UNASSIGN_CANDIDATE",
});

// The list views. COMPLETED is not an allocation state (audit rows only ever record UNALLOCATED /
// ALLOCATED): it is the view of the completed placements (candidateWorkflowStatus.js), allocated or not.
export const ALLOCATION_STATUS = Object.freeze({ UNALLOCATED: "UNALLOCATED", ALLOCATED: "ALLOCATED", COMPLETED: "COMPLETED" });

// One request moves at most this many candidates (five pages of the list):
// enough for any page-level selection, and a mistake can't touch thousands.
export const MAX_ALLOCATION_CANDIDATES = 500;
const MAX_ALLOCATION_ANALYSTS = 50;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const PASSPORT_ID_PATTERN = /^[A-Za-z0-9]{1,20}$/;

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

// ---------------------------------------------------------------- list

// GET /api/admin/work-allocation/candidates?status=&analystId=&search=&page=
//      &<the advanced filters>
//   status          UNALLOCATED (default) | ALLOCATED: allocation to an Analyst
//                   (candidate_allocation), never job assignment. A candidate's jobs
//                   (one, several or none) do not change it. Neither holds a completed placement.
//                   COMPLETED: the completed placements (Departed, Cancelled, Rejected), allocated
//                   or not. The view's condition is always AND-ed with everything else, so no
//                   filter can bring in another view's rows.
//   analystId       with ALLOCATED or COMPLETED: only those Analysts' candidates (comma-separated);
//                   ignored on UNALLOCATED
//   search          the Candidates list's search (candidateSearchWhere)
//   the advanced filters: the Candidates list's own (candidateListFilters.js), all but
//                   `allocation` (the view is the allocation): registeredFrom / registeredTo,
//                   jobType, workflowStatus, stage, name, passport, nic and the others.
// Every filter is applied on the server BEFORE paging, so the totals and the pages are
// those of the whole filtered list, never of one loaded page.
export const ALLOCATION_STAGE_FILTERS = STAGE_FILTERS;
export function parseAllocationListQuery(query = {}) {
    const errors = [];
    const params = { status: ALLOCATION_STATUS.UNALLOCATED, page: 1, pageSize: CANDIDATE_LIST_PAGE_SIZE };
    const single = (field) => queryValue(query, field, errors);
    const status = single("status");
    if (status !== undefined) {
        if (Object.values(ALLOCATION_STATUS).includes(status)) params.status = status;
        else errors.push({ field: "status", message: `must be one of: ${Object.values(ALLOCATION_STATUS).join(", ")}` });
    }
    const page = single("page");
    if (page !== undefined) {
        if (/^\d{1,5}$/.test(page) && Number(page) >= 1 && Number(page) <= 10_000) params.page = Number(page);
        else errors.push({ field: "page", message: "must be a whole number from 1 to 10000" });
    }
    const search = single("search");
    if (search !== undefined) {
        const trimmed = search.trim();
        if (trimmed.length > 100) errors.push({ field: "search", message: "must be at most 100 characters" });
        else if (trimmed) params.search = trimmed;
    }
    // The page's roles (ADMIN, TEAM_LEAD) may use every filter.
    const advanced = parseCandidateFilters(query, { exclude: ["allocation"] });
    errors.push(...advanced.errors);
    Object.assign(params, advanced.filters);
    return errors.length ? { errors } : { params };
}

// The advanced filters of the parsed params (everything but the view, the page and the search).
function filtersOf(params) {
    const { status, page, pageSize, search, ...filters } = params;
    // An Analyst filter means nothing on the Unallocated view.
    if (status === ALLOCATION_STATUS.UNALLOCATED) delete filters.analystId;
    return filters;
}

function allocationWhere(params, filters, scope) {
    return andWhere(scope, workAllocationViewWhere(params.status), params.search ? candidateSearchWhere(params.search) : {}, candidateFilterWhere(filters));
}

// active: the ACCOUNT's status only (the page shows "(inactive)"). A role change (a promoted Analyst)
// keeps the holder active; who may receive candidates is checked when allocating (lockTargets).
const analystView = (user) => (user ? { analystId: user.adminId, name: user.name, role: user.role, active: user.status === USER_STATUS.ACTIVE } : null);

// What a row needs: the Candidates list's Status signals (WORKFLOW_STATUS_SELECT, so Status and
// the stages are computed exactly as there) plus this page's own columns.
const ALLOCATION_SELECT = Object.freeze({
    ...WORKFLOW_STATUS_SELECT,
    contactNumber: true, createdDate: true,
    allocation: { select: { assignedDate: true, analyst: { select: { adminId: true, name: true, role: true, status: true } } } },
});

// Stages (with their completion) and the current stage of a row.
function progressOf(row) {
    const stages = stageList(row.stages, automaticStageMissing(row, row.documents));
    return { stages, currentStage: stages.find((stage) => !stage.completed)?.stage ?? null };
}

// Same order and paging as the Candidates list (pageCandidates): newest registered first,
// passport ID for ties, 100 a page, every filter applied before paging.
// scope: the signed-in user's candidates (candidateAccess.js). The page's roles see every
// candidate (scope {}), but it is AND-ed all the same.
export async function listAllocationCandidates({ db, params, scope = {} }) {
    const filters = filtersOf(params);
    const where = allocationWhere(params, filters, scope);
    const { total, rows } = await pageCandidates({ db, where, filters, select: ALLOCATION_SELECT, page: params.page, pageSize: params.pageSize });
    const statuses = await candidateWorkflowStatuses(db, rows);
    return {
        items: rows.map((row) => {
            const { stages, currentStage } = progressOf(row);
            return {
                ...candidateSummary(row),
                whatsappNumber: row.whatsappNumber ?? null,
                contactNumber: row.contactNumber ?? null,
                registeredDate: row.createdDate.toISOString(),
                stagesCompleted: stages.filter((stage) => stage.completed).length,
                stagesTotal: stages.length,
                currentStage,
                workflowStatus: statuses.get(row.passportId) ?? null,
                analyst: analystView(row.allocation?.analyst),
                assignedDate: row.allocation?.assignedDate?.toISOString() ?? null,
            };
        }),
        pagination: listPagination(params, total),
        filters: {
            status: params.status, analystId: null, search: params.search ?? null,
            registeredFrom: null, registeredTo: null, jobType: null, workflowStatus: null, stage: null,
            ...filters,
        },
    };
}

// ---------------------------------------------------------------- Analysts and workload

// GET /api/admin/work-allocation/analysts: every ACTIVE user the signed-in user may assign to
// (allocationTargetRoles: Analysts and Team Leads), each with its role and how many
// candidates it has now, plus the counts of the Unallocated and Completed views (an unallocated
// completed placement is counted as Completed only). Holders who are no longer
// assignable to this user (inactive or another role) but still hold
// candidates are listed separately, so those candidates can be found and moved. One grouped query for
// the counts.
export async function listAllocationAnalysts({ db }) {
    const roles = allocationTargetRoles();
    const [analysts, groups, unallocated, completed] = await Promise.all([
        db.user.findMany({ where: { role: { in: [...roles] }, status: USER_STATUS.ACTIVE }, select: { adminId: true, name: true, email: true, role: true }, orderBy: [{ name: "asc" }, { adminId: "asc" }] }),
        db.candidateAllocation.groupBy({ by: ["analystId"], _count: { _all: true } }),
        db.candidate.count({ where: workAllocationViewWhere(ALLOCATION_STATUS.UNALLOCATED) }),
        db.candidate.count({ where: workAllocationViewWhere(ALLOCATION_STATUS.COMPLETED) }),
    ]);
    const countOf = new Map(groups.map((group) => [group.analystId, group._count._all]));
    const activeIds = new Set(analysts.map((analyst) => analyst.adminId));
    const formerIds = groups.map((group) => group.analystId).filter((id) => !activeIds.has(id));
    const former = formerIds.length
        ? await db.user.findMany({ where: { adminId: { in: formerIds } }, select: { adminId: true, name: true, role: true }, orderBy: [{ name: "asc" }, { adminId: "asc" }] })
        : [];
    return {
        analysts: analysts.map((analyst) => ({ analystId: analyst.adminId, name: analyst.name, email: analyst.email, role: analyst.role, assignedCount: countOf.get(analyst.adminId) ?? 0 })),
        unavailableAnalysts: former.map((holder) => ({ analystId: holder.adminId, name: holder.name, role: holder.role, assignedCount: countOf.get(holder.adminId) ?? 0 })),
        unallocatedCount: unallocated,
        completedCount: completed,
    };
}

// ---------------------------------------------------------------- assign / reassign / unassign

function parseCandidateIds(body, errors) {
    const ids = body.candidateIds;
    if (!Array.isArray(ids) || ids.length === 0) {
        errors.push({ field: "candidateIds", message: "must be a non-empty list of passport IDs" });
        return [];
    }
    if (ids.length > MAX_ALLOCATION_CANDIDATES) {
        errors.push({ field: "candidateIds", message: `must hold at most ${MAX_ALLOCATION_CANDIDATES} candidates` });
        return [];
    }
    if (!ids.every((id) => typeof id === "string" && PASSPORT_ID_PATTERN.test(id))) {
        errors.push({ field: "candidateIds", message: "must be passport IDs (letters and digits)" });
        return [];
    }
    if (new Set(ids).size !== ids.length) {
        errors.push({ field: "candidateIds", message: "must not repeat a candidate" });
        return [];
    }
    return ids;
}

// POST /api/admin/work-allocation/assign
//   { candidateIds: [passportId, ...],
//     allocations: [{ analystId, count }, ...],   counts add up to candidateIds.length
//     reassign: boolean }                          required to move allocated candidates
// One Analyst is simply one allocation with the full count.
export function parseAssignBody(body) {
    const errors = [];
    if (!isObject(body)) return { errors: [{ field: "body", message: "must be a JSON object" }] };
    const candidateIds = parseCandidateIds(body, errors);
    const allocations = [];
    if (!Array.isArray(body.allocations) || body.allocations.length === 0) {
        errors.push({ field: "allocations", message: "must be a non-empty list of { analystId, count }" });
    } else if (body.allocations.length > MAX_ALLOCATION_ANALYSTS) {
        errors.push({ field: "allocations", message: `must name at most ${MAX_ALLOCATION_ANALYSTS} Analysts` });
    } else {
        const seen = new Set();
        for (const [index, entry] of body.allocations.entries()) {
            const field = `allocations[${index}]`;
            if (!isObject(entry) || typeof entry.analystId !== "string" || !ID_PATTERN.test(entry.analystId)) {
                errors.push({ field: `${field}.analystId`, message: "must be a user ID" });
                continue;
            }
            if (!Number.isInteger(entry.count) || entry.count < 0) {
                errors.push({ field: `${field}.count`, message: "must be a whole number, 0 or more" });
                continue;
            }
            if (seen.has(entry.analystId)) {
                errors.push({ field: `${field}.analystId`, message: "must not repeat an Analyst" });
                continue;
            }
            seen.add(entry.analystId);
            if (entry.count > 0) allocations.push({ analystId: entry.analystId, count: entry.count });
        }
        if (!errors.length && !allocations.length) errors.push({ field: "allocations", message: "must give at least one Analyst a count above 0" });
    }
    if (!errors.length) {
        const sum = allocations.reduce((total, entry) => total + entry.count, 0);
        if (sum !== candidateIds.length) {
            errors.push({ field: "allocations", message: `counts must add up to the ${candidateIds.length} selected candidates (they add up to ${sum})`, code: "COUNT_MISMATCH" });
        }
    }
    if (body.reassign !== undefined && typeof body.reassign !== "boolean") errors.push({ field: "reassign", message: "must be true or false" });
    return errors.length ? { errors } : { values: { candidateIds, allocations, reassign: body.reassign === true } };
}

function parseAnalystIds(body, errors) {
    const ids = body.analystIds;
    if (!Array.isArray(ids) || ids.length === 0) {
        errors.push({ field: "analystIds", message: "must be a non-empty list of analyst IDs" });
        return [];
    }
    if (ids.length > MAX_ALLOCATION_ANALYSTS) {
        errors.push({ field: "analystIds", message: `must name at most ${MAX_ALLOCATION_ANALYSTS} Analysts` });
        return [];
    }
    if (!ids.every((id) => typeof id === "string" && ID_PATTERN.test(id))) {
        errors.push({ field: "analystIds", message: "must be user IDs" });
        return [];
    }
    if (new Set(ids).size !== ids.length) {
        errors.push({ field: "analystIds", message: "must not repeat an Analyst" });
        return [];
    }
    return ids;
}

// POST /api/admin/work-allocation/auto-allocate
//   { candidateIds: [passportId, ...], analystIds: [analystId, ...] }
export function parseAutoAllocateBody(body) {
    const errors = [];
    if (!isObject(body)) return { errors: [{ field: "body", message: "must be a JSON object" }] };
    const candidateIds = parseCandidateIds(body, errors);
    const analystIds = parseAnalystIds(body, errors);
    return errors.length ? { errors } : { values: { candidateIds, analystIds } };
}

// POST /api/admin/work-allocation/unassign  { candidateIds: [...], confirm: true }
export function parseUnassignBody(body) {
    const errors = [];
    if (!isObject(body)) return { errors: [{ field: "body", message: "must be a JSON object" }] };
    const candidateIds = parseCandidateIds(body, errors);
    if (body.confirm !== true) errors.push({ field: "confirm", message: "must be true: unassigning is explicit" });
    return errors.length ? { errors } : { values: { candidateIds } };
}

const audit = (tx, rows) => (rows.length ? tx.auditLog.createMany({ data: rows }) : null);
const auditRow = ({ actor, action, passportId, from, to }) => ({
    auditId: crypto.randomUUID(),
    adminId: actor.adminId,
    action,
    passportId,
    previousStatus: from ? ALLOCATION_STATUS.ALLOCATED : ALLOCATION_STATUS.UNALLOCATED,
    newStatus: to ? ALLOCATION_STATUS.ALLOCATED : ALLOCATION_STATUS.UNALLOCATED,
    reason: action === ALLOCATION_AUDIT_ACTION.UNASSIGN ? `Unassigned from ${from.name}` : `Assigned to ${to.name}`,
    // The Analyst's ID and name at the time (names can change later).
    previousValue: from ? JSON.stringify({ analystId: from.adminId, name: from.name }) : null,
    newValue: to ? JSON.stringify({ analystId: to.adminId, name: to.name }) : null,
});

// Locks the candidates (FOR UPDATE) so two allocations of the same
// candidates run one after the other, and returns them in the list order
// (newest registered first, passport ID for ties) with their current
// Analyst. Throws when any candidate no longer exists.
async function lockCandidates(tx, candidateIds) {
    const rows = await tx.$queryRaw`
        SELECT c."passport_id" AS "passportId", a."analyst_id" AS "analystId"
        FROM "candidate" c
        LEFT JOIN "candidate_allocation" a ON a."passport_id" = c."passport_id"
        WHERE c."passport_id" = ANY(${candidateIds})
        ORDER BY c."created_date" DESC, c."passport_id" ASC
        FOR UPDATE OF c`;
    if (rows.length !== candidateIds.length) {
        const found = new Set(rows.map((row) => row.passportId));
        const missing = candidateIds.filter((id) => !found.has(id));
        throw new CandidateError(409, "CANDIDATE_NOT_AVAILABLE", `${missing.length} selected candidate${missing.length === 1 ? " is" : "s are"} no longer available. Nothing was changed; refresh and try again.`);
    }
    return rows;
}

// Every target must be an ACTIVE user holding one of `roles` (allocationTargetRoles()),
// checked inside the transaction (rows locked FOR SHARE so a role change or deactivation can't slip in
// between the check and the write).
async function lockAllocationTargets(tx, analystIds) {
    const roles = allocationTargetRoles();
    const rows = await tx.$queryRaw`
        SELECT "admin_id" AS "adminId", "name", "role", "status" FROM "user"
        WHERE "admin_id" = ANY(${analystIds}) FOR SHARE`;
    const byId = new Map(rows.map((row) => [row.adminId, row]));
    for (const id of analystIds) {
        const user = byId.get(id);
        if (!user) throw new CandidateError(409, "ANALYST_NOT_FOUND", "A selected Analyst no longer exists. Nothing was changed.");
        if (!roles.includes(user.role)) {
            throw new CandidateError(409, "NOT_AN_ANALYST", `${user.name} is not an Analyst or a Team Lead. Nothing was changed.`);
        }
        if (user.status !== USER_STATUS.ACTIVE) throw new CandidateError(409, "ANALYST_INACTIVE", `${user.name} is not an active user. Nothing was changed.`);
    }
    return byId;
}

async function namesOf(tx, ids) {
    if (!ids.length) return new Map();
    const users = await tx.user.findMany({ where: { adminId: { in: ids } }, select: { adminId: true, name: true } });
    return new Map(users.map((user) => [user.adminId, user]));
}

// Assigns the candidates, all or nothing, in one transaction. Order: the
// candidates are taken newest registered first (passport ID for ties: the
// list order, independent of the order they were ticked) and handed out in
// the order of `allocations`: the first Analyst gets the first `count`, the
// next Analyst the next `count`, and so on. Candidates that are already
// allocated are only moved with `reassign: true` (else 409, nothing
// changed), so a second manager working from a stale page never silently
// overwrites the first one's allocation. A candidate that would stay with
// the same Analyst is left as it is and not audited.
// After the commit, each Analyst who received candidates is notified once (A1), with the number
// newly assigned or reassigned to them; one left with the same Analyst is not counted.
export async function assignCandidates({ db, actor, candidateIds, allocations, reassign = false }) {
    let received = [];
    const result = await db.$transaction(async (tx) => {
        const rows = await lockCandidates(tx, candidateIds);
        const analysts = await lockAllocationTargets(tx, allocations.map((entry) => entry.analystId));
        const allocated = rows.filter((row) => row.analystId);
        if (allocated.length && !reassign) {
            throw new CandidateError(409, "ALREADY_ALLOCATED", `${allocated.length} selected candidate${allocated.length === 1 ? " is" : "s are"} already allocated. Nothing was changed; confirm a reassignment to move them.`);
        }
        const previous = await namesOf(tx, [...new Set(allocated.map((row) => row.analystId))]);

        const plan = [];
        let next = 0;
        for (const { analystId, count } of allocations) {
            for (const row of rows.slice(next, next + count)) plan.push({ passportId: row.passportId, from: row.analystId, to: analystId });
            next += count;
        }
        const changes = plan.filter((entry) => entry.from !== entry.to);

        const now = new Date();
        const fresh = changes.filter((entry) => !entry.from);
        if (fresh.length) {
            await tx.candidateAllocation.createMany({ data: fresh.map((entry) => ({ passportId: entry.passportId, analystId: entry.to, assignedDate: now })) });
        }
        // Moves: one statement per target Analyst, never one per candidate.
        for (const { analystId } of allocations) {
            const moved = changes.filter((entry) => entry.from && entry.to === analystId).map((entry) => entry.passportId);
            if (moved.length) await tx.candidateAllocation.updateMany({ where: { passportId: { in: moved } }, data: { analystId, assignedDate: now } });
        }
        await audit(tx, changes.map((entry) => auditRow({
            actor,
            action: entry.from ? ALLOCATION_AUDIT_ACTION.REASSIGN : ALLOCATION_AUDIT_ACTION.ASSIGN,
            passportId: entry.passportId,
            from: entry.from ? previous.get(entry.from) ?? { adminId: entry.from, name: entry.from } : null,
            to: analysts.get(entry.to),
        })));

        received = changes.map((entry) => ({ analystId: entry.to, count: 1, passportId: entry.passportId }));
        return {
            assigned: fresh.length,
            reassigned: changes.length - fresh.length,
            unchanged: plan.length - changes.length,
            byAnalyst: allocations.map(({ analystId, count }) => ({ analystId, name: analysts.get(analystId).name, count })),
        };
    });
    await notifyCandidatesAllocated(db, { counts: received });
    return result;
}

// Bulk candidate import (candidateImportService.js): each row's OFFICER, already matched to ONE user
// in the preview. Inside the caller's transaction. The officer can hold any role (the sheet's officer
// is whoever handles the candidate), but must still be ACTIVE: checked here under FOR SHARE, so a
// deactivation can't slip in. One deactivated or deleted meanwhile is skipped (that candidate stays
// unallocated, as OFFICER_NOT_ACTIVE / OFFICER_NOT_FOUND are warnings in the import's plan: the row is
// still imported). Only unallocated candidates: one that is already allocated (to anyone) keeps its
// allocation (a reassignment is reassignImportedCandidates). ASSIGN_CANDIDATE is audited as for a
// manual allocation. entries: [{ passportId, analystId }]. Returns the passport IDs allocated.
// auditIds (optional Map): receives passportId -> the audit_logs id of that ASSIGN_CANDIDATE row, so the import's
// change ledger can name the audit row of each allocation it made (the import's A1 notification is
// counted from that ledger when the import is closed, candidateImportService.js).
export async function allocateImportedCandidates(tx, { actor, entries, auditIds = null }) {
    if (!entries.length) return [];
    const officerIds = [...new Set(entries.map((entry) => entry.analystId))];
    const rows = await tx.$queryRaw`
        SELECT "admin_id" AS "adminId", "name", "status" FROM "user"
        WHERE "admin_id" = ANY(${officerIds}) FOR SHARE`;
    const officers = new Map(rows.filter((row) => row.status === USER_STATUS.ACTIVE).map((row) => [row.adminId, row]));
    const known = entries.filter((entry) => officers.has(entry.analystId));
    if (!known.length) return [];
    const taken = new Set((await tx.candidateAllocation.findMany({
        where: { passportId: { in: known.map((entry) => entry.passportId) } }, select: { passportId: true },
    })).map((row) => row.passportId));
    const fresh = known.filter((entry) => !taken.has(entry.passportId));
    if (!fresh.length) return [];
    await tx.candidateAllocation.createMany({ data: fresh.map((entry) => ({ passportId: entry.passportId, analystId: entry.analystId, assignedDate: new Date() })), skipDuplicates: true });
    const rowsToAudit = fresh.map((entry) => auditRow({ actor, action: ALLOCATION_AUDIT_ACTION.ASSIGN, passportId: entry.passportId, from: null, to: officers.get(entry.analystId) }));
    await audit(tx, rowsToAudit);
    for (const row of rowsToAudit) auditIds?.set(row.passportId, row.auditId);
    return fresh.map((entry) => entry.passportId);
}

// Bulk candidate import: a candidate the sheet names another OFFICER for than its current holder is moved to that
// officer (the sheet is the source of truth for who handles the candidate). Inside the caller's transaction.
// entries: [{ passportId, analystId (the officer), previousAnalystId (the holder the plan saw) }]. The officers are
// locked FOR SHARE: one deactivated or deleted meanwhile is skipped (the candidate keeps its holder). Compare-and-swap:
// a candidate is moved only while it is still held by previousAnalystId (one moved or unassigned since the plan
// keeps what someone else did). One statement per (holder, officer) pair, never one per candidate.
// REASSIGN_CANDIDATE is audited as for a manual reassignment. Returns the passport IDs moved; auditIds (optional Map)
// receives passportId -> the audit_logs id of its REASSIGN_CANDIDATE row.
export async function reassignImportedCandidates(tx, { actor, entries, auditIds = null }) {
    if (!entries.length) return [];
    const userIds = [...new Set(entries.flatMap((entry) => [entry.analystId, entry.previousAnalystId]))];
    const rows = await tx.$queryRaw`
        SELECT "admin_id" AS "adminId", "name", "status" FROM "user"
        WHERE "admin_id" = ANY(${userIds}) FOR SHARE`;
    const users = new Map(rows.map((row) => [row.adminId, row]));
    const usable = entries.filter((entry) => users.get(entry.analystId)?.status === USER_STATUS.ACTIVE && entry.previousAnalystId && entry.previousAnalystId !== entry.analystId);
    const pairs = new Map();
    for (const entry of usable) {
        const key = `${entry.previousAnalystId}\u0000${entry.analystId}`;
        if (!pairs.has(key)) pairs.set(key, { from: entry.previousAnalystId, to: entry.analystId, passportIds: [] });
        pairs.get(key).passportIds.push(entry.passportId);
    }
    const now = new Date();
    const moved = [];
    for (const { from, to, passportIds } of pairs.values()) {
        const updated = await tx.$queryRaw`
            UPDATE "candidate_allocation" SET "analyst_id" = ${to}, "assigned_date" = ${now}
            WHERE "passport_id" = ANY(${passportIds}) AND "analyst_id" = ${from}
            RETURNING "passport_id" AS "passportId"`;
        for (const row of updated) moved.push({ passportId: row.passportId, from, to });
    }
    const rowsToAudit = moved.map((entry) => auditRow({
        actor, action: ALLOCATION_AUDIT_ACTION.REASSIGN, passportId: entry.passportId,
        from: users.get(entry.from) ?? { adminId: entry.from, name: entry.from }, to: users.get(entry.to),
    }));
    await audit(tx, rowsToAudit);
    for (const row of rowsToAudit) auditIds?.set(row.passportId, row.auditId);
    return moved.map((entry) => entry.passportId);
}

// Returns the candidates to Unallocated, all or nothing. Candidates that are
// already unallocated are left as they are. The previous holders are no longer
// assigned to them; an Analyst loses access on their next request (a Team Lead
// still sees every candidate).
export async function unassignCandidates({ db, actor, candidateIds }) {
    return db.$transaction(async (tx) => {
        const rows = await lockCandidates(tx, candidateIds);
        const allocated = rows.filter((row) => row.analystId);
        const previous = await namesOf(tx, [...new Set(allocated.map((row) => row.analystId))]);
        if (allocated.length) await tx.candidateAllocation.deleteMany({ where: { passportId: { in: allocated.map((row) => row.passportId) } } });
        await audit(tx, allocated.map((row) => auditRow({
            actor,
            action: ALLOCATION_AUDIT_ACTION.UNASSIGN,
            passportId: row.passportId,
            from: previous.get(row.analystId) ?? { adminId: row.analystId, name: row.analystId },
            to: null,
        })));
        return { unassigned: allocated.length, alreadyUnallocated: rows.length - allocated.length };
    });
}

// Roles that hold no candidates: a user given one of them has their candidates returned to
// Unallocated (unallocateForRoleChange). Only the NEW role decides; any other change (a promotion,
// Team Lead -> Analyst) keeps every allocation.
export const UNALLOCATING_ROLES = Object.freeze([ROLES.REGISTRATION_DESK, ROLES.JOB_HANDLER]);

// A role change (userAccountService.js, retiredRoleService.js), inside the caller's transaction, so
// the role and the allocations change together or not at all. The holder's active candidates go
// to Unallocated, one UNASSIGN_CANDIDATE audit row each; completed placements (Departed, Cancelled,
// Rejected) keep their holder. Returns how many were unallocated.
export async function unallocateForRoleChange(tx, { actor, holder, newRole }) {
    if (!UNALLOCATING_ROLES.includes(newRole)) return 0;
    // The holder's allocation rows, locked: a concurrent reassignment or unassignment of one of them
    // runs before or after this one, and the read below sees its result. (Test fakes skip the lock.)
    if (typeof tx.$queryRaw === "function") {
        await tx.$queryRaw`SELECT "passport_id" FROM "candidate_allocation" WHERE "analyst_id" = ${holder.adminId} ORDER BY "passport_id" FOR UPDATE`;
    }
    const rows = await tx.candidateAllocation.findMany({
        where: { analystId: holder.adminId, candidate: { is: notCompletedPlacementWhere() } },
        select: { passportId: true },
        orderBy: { passportId: "asc" },
    });
    if (!rows.length) return 0;
    const passportIds = rows.map((row) => row.passportId);
    await tx.candidateAllocation.deleteMany({ where: { passportId: { in: passportIds }, analystId: holder.adminId } });
    const from = { adminId: holder.adminId, name: holder.name };
    await audit(tx, passportIds.map((passportId) => ({
        ...auditRow({ actor, action: ALLOCATION_AUDIT_ACTION.UNASSIGN, passportId, from, to: null }),
        reason: `Unassigned from ${holder.name}: role changed to ${newRole}`,
    })));
    return passportIds.length;
}

// Automatically distributes eligible unallocated candidates equally among
// the selected Analysts in one transaction.
//
// 1. Locks the candidate rows FOR UPDATE (ordered newest registered first,
//    passport ID for ties: deterministic list order).
// 2. Locks the target Analysts FOR SHARE (must all be ACTIVE Analysts).
// 3. Resolves eligible unallocated candidates vs already allocated candidates
//    (conflicts are skipped; they are never silently reassigned or duplicated).
// 4. Calculates:
//    equalAllocationCount = floor(eligibleCount / analystCount)
//    allocatedCount = equalAllocationCount * analystCount
//    remainder = eligibleCount - allocatedCount
// 5. Assigns exactly equalAllocationCount candidates to each selected Analyst.
// 6. Remainder candidates remain unallocated in the database.
// 7. Audits every new allocation with ASSIGN_CANDIDATE.
// After the commit, each Analyst who received candidates is notified once (A1).
export async function autoAllocateCandidates({ db, actor, candidateIds, analystIds }) {
    let received = [];
    const result = await db.$transaction(async (tx) => {
        const rows = await lockCandidates(tx, candidateIds);
        const analysts = await lockAllocationTargets(tx, analystIds);
        const orderedAnalysts = analystIds.map((id) => analysts.get(id));

        const eligibleRows = rows.filter((row) => !row.analystId);
        const conflictingRows = rows.filter((row) => Boolean(row.analystId));

        const eligibleCount = eligibleRows.length;
        const analystCount = orderedAnalysts.length;
        const equalAllocationCount = analystCount > 0 ? Math.floor(eligibleCount / analystCount) : 0;
        const allocatedCount = equalAllocationCount * analystCount;
        const remainderCount = eligibleCount - allocatedCount;

        const plan = [];
        let offset = 0;
        for (const analyst of orderedAnalysts) {
            const chunk = eligibleRows.slice(offset, offset + equalAllocationCount);
            for (const row of chunk) {
                plan.push({ passportId: row.passportId, analystId: analyst.adminId });
            }
            offset += equalAllocationCount;
        }

        const now = new Date();
        if (plan.length) {
            await tx.candidateAllocation.createMany({
                data: plan.map((entry) => ({
                    passportId: entry.passportId,
                    analystId: entry.analystId,
                    assignedDate: now,
                })),
            });
            await audit(tx, plan.map((entry) => auditRow({
                actor,
                action: ALLOCATION_AUDIT_ACTION.ASSIGN,
                passportId: entry.passportId,
                from: null,
                to: analysts.get(entry.analystId),
            })));
        }

        received = plan.map((entry) => ({ analystId: entry.analystId, count: 1, passportId: entry.passportId }));
        const remainderRows = eligibleRows.slice(allocatedCount);
        const unallocatedCandidateIds = remainderRows.map((r) => r.passportId);
        const skippedCandidateIds = conflictingRows.map((r) => r.passportId);

        return {
            selectedCount: rows.length,
            eligibleCount,
            allocatedCount,
            analystCount,
            equalAllocationCount,
            remainderCount,
            conflictsCount: conflictingRows.length,
            skippedCount: conflictingRows.length,
            unallocatedCandidateIds,
            skippedCandidateIds,
            byAnalyst: orderedAnalysts.map((a) => ({
                analystId: a.adminId,
                name: a.name,
                count: equalAllocationCount,
            })),
        };
    });
    await notifyCandidatesAllocated(db, { counts: received });
    return result;
}

