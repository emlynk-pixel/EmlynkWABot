// Where routes/admin.js gets its default permission gate (src/access/permissionEnforcement.js), without
// importing src/access itself: src/createApp.js registers the process's permission runtime here when it
// is loaded, and a test may register its own first. Nothing registered (a router built on its own, as
// most tests do): no gate, so the router behaves exactly as before.
//
// A provider returns { gate } where gate is an Express middleware or null (mode off or shadow, or
// enforce with no valid group).

let provider = null;

export function setPermissionRuntimeProvider(next, { replace = false } = {}) {
    if (provider && !replace) return false;
    provider = typeof next === "function" ? next : null;
    return true;
}

export const hasPermissionRuntimeProvider = () => provider !== null;

export function defaultPermissionRuntime() {
    try {
        return provider ? provider() : null;
    } catch {
        return null;
    }
}

export const defaultPermissionGate = () => defaultPermissionRuntime()?.gate ?? null;
