// Route groups for per-group enforcement (access-notification-audit.md section 11g, D1 and D8).
// Every route of ADMIN_ROUTE_PERMISSIONS belongs to exactly one group; test/permissionEnforcement.test.js
// fails on a route with no group or two groups, and on an empty group. GET /auth/me is in no group and
// is never enforced (D9).
//
// Ids are stable: they are what PERMISSIONS_ENFORCE_GROUPS lists. Order is the enablement order (D8).
// Membership follows the route tiers in routes/admin.js (e.g. DASHBOARD_READERS "documents, review,
// police" -> review; MASTER_DATA_STAFF "Agents and Client Management" -> master_data) and the catalog
// labels (job_types.manage "Settings: Job Types" -> settings).

import { ADMIN_ROUTE_PERMISSIONS } from "./routePermissions.js";

const A = "/api/admin";
const CANDIDATE = `${A}/candidates/:passportId`;

// Each group: patterns tested against the route's path (the part after "METHOD ").
export const ROUTE_GROUPS = Object.freeze([
    { id: "reports", order: 1, patterns: [new RegExp(`^${A}/reports/`)] },
    { id: "audit_logs", order: 2, patterns: [new RegExp(`^${A}/audit-logs(/|$)`)] },
    { id: "master_data", order: 3, patterns: [new RegExp(`^${A}/(agents|agent-options|client-management|client-options)(/|$)`)] },
    { id: "notifications", order: 4, patterns: [new RegExp(`^${A}/notifications(/|$)`)] },
    { id: "jobs", order: 5, patterns: [new RegExp(`^${A}/(jobs|job-options|job-candidate-options|job-type-choices)(/|$)`)] },
    { id: "settings", order: 6, patterns: [new RegExp(`^${A}/settings/`), new RegExp(`^${A}/job-types(/|$)`)] },
    { id: "users", order: 7, patterns: [new RegExp(`^${A}/users(/|$)`)] },
    { id: "review", order: 8, patterns: [new RegExp(`^${A}/(review|police|documents|clients|temporary-documents)(/|$)`)] },
    { id: "candidate_work", order: 9, patterns: [new RegExp(`^${CANDIDATE}/(call-logs|additional-details|form-submission|form-share)(/|$)`), new RegExp(`^${A}/follow-ups(/|$)`)] },
    { id: "work_allocation", order: 10, patterns: [new RegExp(`^${A}/work-allocation/`)] },
    { id: "overview", order: 11, patterns: [new RegExp(`^${A}/overview$`)] },
    { id: "visa", order: 12, patterns: [new RegExp(`^${CANDIDATE}/visa-submission/`), new RegExp(`^${A}/visa-submission/`)] },
    { id: "candidate_documents", order: 13, patterns: [new RegExp(`^${CANDIDATE}/documents/`)] },
    { id: "candidates_core", order: 14, patterns: [new RegExp(`^${A}/candidates$`), new RegExp(`^${CANDIDATE}(/(stages/:stage|verification|final-status))?$`), new RegExp(`^${A}/(candidate-filter-options|candidate-suggestions)$`)] },
].map((group) => Object.freeze({ ...group, patterns: Object.freeze(group.patterns) })));

export const ROUTE_GROUP_IDS = Object.freeze(ROUTE_GROUPS.map((group) => group.id));

const pathOfKey = (routeKey) => routeKey.slice(routeKey.indexOf(" ") + 1);

// Every group whose patterns match `routeKey` (the registry test requires exactly one).
export const groupsMatching = (routeKey) => ROUTE_GROUPS.filter((group) => group.patterns.some((pattern) => pattern.test(pathOfKey(routeKey)))).map((group) => group.id);

// routeKey -> group id, for every ADMIN_ROUTE_PERMISSIONS route (the first match; the test proves it is the only one).
export const ROUTE_GROUP_OF = Object.freeze(Object.fromEntries(Object.keys(ADMIN_ROUTE_PERMISSIONS).map((key) => [key, groupsMatching(key)[0] ?? null])));

export const groupOfRoute = (routeKey) => (routeKey && Object.hasOwn(ROUTE_GROUP_OF, routeKey) ? ROUTE_GROUP_OF[routeKey] : null);
