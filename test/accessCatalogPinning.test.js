// Gap test added by the independent test pass (ACCESS_TEST_REPORT.md): pins the headline numbers of the Access &
// Notification Management audit (58 keys, 56 grantable, six built-in roles, per-role baseline counts, 26 notification
// types, mandatory locks). Pure module imports: no database, no .env, no network. Existing tests are untouched.
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { PERMISSION_KEYS, PERMISSIONS } from "../src/access/permissionCatalog.js";
import { BASELINE_ROLES, baselinePermissions } from "../src/access/permissionBaseline.js";
import { NOTIFICATION_TYPES, NOTIFICATION_TYPE_CODES } from "../src/access/notificationCatalog.js";

describe("access catalogue headline numbers", () => {
    test("58 permission keys, 56 grantable; only access.manage and users.manage are not grantable", () => {
        assert.equal(PERMISSION_KEYS.length, 58);
        const notGrantable = PERMISSION_KEYS.filter((key) => !PERMISSIONS[key].grantable).sort();
        assert.deepEqual(notGrantable, ["access.manage", "users.manage"]);
        assert.equal(PERMISSION_KEYS.length - notGrantable.length, 56);
    });

    test("six built-in roles with the seeded granted counts (audit 11e)", () => {
        assert.deepEqual([...BASELINE_ROLES].sort(), ["ADMIN", "ANALYST", "JOB_HANDLER", "OWNER", "REGISTRATION_DESK", "TEAM_LEAD"]);
        const counts = Object.fromEntries(BASELINE_ROLES.map((role) => [role, new Set(baselinePermissions(role)).size]));
        assert.deepEqual(counts, { OWNER: 58, ADMIN: 51, TEAM_LEAD: 32, ANALYST: 21, REGISTRATION_DESK: 7, JOB_HANDLER: 13 });
    });

    test("only OWNER and ADMIN hold access.manage and users.manage", () => {
        for (const role of BASELINE_ROLES) {
            const held = new Set(baselinePermissions(role));
            const expected = role === "OWNER" || role === "ADMIN";
            assert.equal(held.has("access.manage"), expected, `${role} access.manage`);
            assert.equal(held.has("users.manage"), expected, `${role} users.manage`);
        }
    });
});

describe("notification catalogue headline numbers", () => {
    test("26 unique notification types", () => {
        assert.equal(NOTIFICATION_TYPES.length, 26);
        assert.equal(new Set(NOTIFICATION_TYPE_CODES).size, 26);
    });

    test("mandatory locks are exactly A1, A3, A5, B2, C3, D4, E9, F1, F2", () => {
        const mandatory = NOTIFICATION_TYPES.filter((entry) => entry.mandatory).map((entry) => entry.typeCode.split("_")[0]).sort();
        assert.deepEqual(mandatory, ["A1", "A3", "A5", "B2", "C3", "D4", "E9", "F1", "F2"]);
    });
});
