import { ALL_ROLES } from "../middleware/requireRole.js";
import { CANDIDATE_SCOPE } from "../access/permissionCatalog.js";
import { BASELINE_ROLE_ATTRIBUTES } from "../access/permissionBaseline.js";
import { validateRole } from "../access/roleValidation.js";

// Which candidates a signed-in user may see and change (Work Allocation).
// The one place the rule lives; every candidate route and every list that
// names candidates goes through it, on every request (the user's role is
// read from the database by requireActiveUser, and the allocation here), so
// a reassignment or role change applies to the very next request.
//
//   OWNER, ADMIN, TEAM_LEAD,            every candidate
//   REGISTRATION_DESK
//   JOB_HANDLER                         every candidate a job may take, through the Jobs
//                                       workflow only (routes/admin.js gives it no
//                                       Candidates route), to staff its jobs
//   ANALYST                             only the candidates allocated to them
//                                       (candidate_allocation.analyst_id)
//   custom roles                        driven by access_role.candidate_scope (default allocated)
//   anything else                       none (fails closed; a retired MANAGER too)

// Matches no candidate: a passport ID is never empty.
const NO_CANDIDATE = Object.freeze({ passportId: { in: [] } });

const VALID_SCOPES = new Set([CANDIDATE_SCOPE.ALL, CANDIDATE_SCOPE.ALLOCATED, "none"]);

function scopeOfUser(user) {
    if (!user) return "none";
    if (VALID_SCOPES.has(user.candidateScope)) return user.candidateScope;
    return BASELINE_ROLE_ATTRIBUTES[user.role]?.candidateScope ?? "none";
}

export const isCandidateScoped = (user) => scopeOfUser(user) !== CANDIDATE_SCOPE.ALL;

// A Prisma `where` for public.candidate: {} for unrestricted roles, the
// user's own allocations when scoped to allocated, or NO_CANDIDATE (fail closed).
// Combine with other conditions under AND, never by spreading, so it can't be overridden.
export function candidateScope(user) {
    const scope = scopeOfUser(user);
    if (scope === CANDIDATE_SCOPE.ALL) return {};
    if (scope === CANDIDATE_SCOPE.ALLOCATED && user?.adminId) return { allocation: { is: { analystId: user.adminId } } };
    return NO_CANDIDATE;
}

// Resolves `candidateScope` from access_role for custom-role callers that were not loaded
// through requireActiveUser (direct service calls or test harnesses). Built-in roles never
// depend on database rows; unknown or unavailable roles fail closed ("none").
export async function resolveUserCandidateScope(db, user) {
    if (!user || VALID_SCOPES.has(user.candidateScope) || ALL_ROLES.includes(user.role)) return user;
    const check = await validateRole(db, user.role);
    const scope = check.valid && check.roleRow && VALID_SCOPES.has(check.roleRow.candidate_scope)
        ? check.roleRow.candidate_scope
        : "none";
    return { ...user, candidateScope: scope };
}

// `where` AND the user's scope (or `where` alone when unrestricted).
export function scopedWhere(user, where = {}) {
    if (!isCandidateScoped(user)) return where;
    return Object.keys(where).length ? { AND: [where, candidateScope(user)] } : candidateScope(user);
}

// ---- the same scope for the other tables (Overview, Review Queue, reports).
// Each takes the `scope` from candidateScope(user) ({} = unrestricted) and
// returns a Prisma `where` fragment ({} when unrestricted, so an unrestricted
// user's queries are exactly what they were).

const isUnrestricted = (scope) => !scope || Object.keys(scope).length === 0;

// Rows that belong to one candidate (documents, call logs, stages): only the
// user's candidates.
export const linkedScope = (scope) => (isUnrestricted(scope) ? {} : { user: scope });

// Submissions (temporary_data): the user's candidates' and the ones not yet
// linked to any candidate (waiting files nobody owns yet, which is the review
// work). Once a file is linked, it follows the candidate's allocation.
export const submissionScope = (scope) => (isUnrestricted(scope) ? {} : { OR: [{ passportId: null }, { user: scope }] });

// Audit entries name a candidate by passport ID only (no relation): the
// entries about the user's candidates. One indexed query for the IDs.
export async function auditScope(db, scope) {
    if (isUnrestricted(scope)) return {};
    const rows = await db.candidate.findMany({ where: scope, select: { passportId: true } });
    return { passportId: { in: rows.map((row) => row.passportId) } };
}

// Conditions AND-ed; empty ones dropped, and a single one returned as it is.
export function andWhere(...parts) {
    const used = parts.filter((part) => part && Object.keys(part).length);
    if (used.length === 0) return {};
    return used.length === 1 ? used[0] : { AND: used };
}

// `{ where }` for a query that had no filter before, or nothing when the
// fragment is empty (the unrestricted call is unchanged).
export const whereOnly = (fragment) => (isUnrestricted(fragment) ? {} : { where: fragment });

// The passport IDs a scoped user may see, or null for "every candidate".
// For lists computed in memory (the Police Workflow). An Analyst's set is
// their allocations: one indexed query.
export async function accessiblePassportIds(db, user) {
    const scopedUser = await resolveUserCandidateScope(db, user);
    if (!isCandidateScoped(scopedUser)) return null;
    const rows = await db.candidate.findMany({ where: candidateScope(scopedUser), select: { passportId: true } });
    return new Set(rows.map((row) => row.passportId));
}

// True when the user may open the stored candidate `passportId`.
export async function canAccessCandidate(db, user, passportId) {
    const scopedUser = await resolveUserCandidateScope(db, user);
    if (!isCandidateScoped(scopedUser)) return true;
    const row = await db.candidate.findFirst({ where: { AND: [{ passportId }, candidateScope(scopedUser)] }, select: { passportId: true } });
    return Boolean(row);
}
