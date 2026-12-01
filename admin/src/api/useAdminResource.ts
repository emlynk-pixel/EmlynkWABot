import { useCallback, useEffect, useState } from "react";
import { useAuth } from "../auth/AuthProvider";
import { useSync } from "../sync/SyncProvider";
import { ACCESS_AUTO_RETRIES, ACCESS_RETRYING_MESSAGE, accessRetryDelaySeconds, ApiError } from "./client";

export type Resource<T> =
    | { status: "loading"; data: T | null; error: null }
    | { status: "success"; data: T; error: null }
    | { status: "error"; data: T | null; error: ApiError };

// Loads one admin API resource for the signed-in admin. `key` identifies the
// request (e.g. the query string); a new key reloads, and an older request
// still in flight is aborted. A 401 means the session ended (expired or
// admin deactivated), so the admin is signed out and sent to the login page.
// Sync (header) reloads it with the same key; the data on screen stays
// visible while it reloads.
// A 503 ACCESS_UNAVAILABLE is temporary and never signs out: the resource shows
// ACCESS_RETRYING_MESSAGE and is re-read after Retry-After (5 s when absent,
// clamped to 1-30 s), up to ACCESS_AUTO_RETRIES times; then the calm
// ACCESS_UNAVAILABLE_MESSAGE stays with the page's manual retry. A new key,
// a reload or unmounting cancels a pending retry.
export function useAdminResource<T>(key: string, load: (token: string, signal: AbortSignal) => Promise<T>) {
    const { token, signOut } = useAuth();
    const [state, setState] = useState<Resource<T>>({ status: "loading", data: null, error: null });
    const [attempt, setAttempt] = useState(0);
    const { version: syncVersion, track } = useSync();

    useEffect(() => {
        if (!token) return;
        const controller = new AbortController();
        let retryTimer: ReturnType<typeof setTimeout> | undefined;
        let autoRetries = 0;
        setState((previous) => ({ status: "loading", data: previous.data, error: null }));
        const run = () => {
            const request = load(token, controller.signal);
            track(request);
            request
                .then((data) => setState({ status: "success", data, error: null }))
                .catch((error: unknown) => {
                    if ((error as Error)?.name === "AbortError") return;
                    const apiError = error instanceof ApiError ? error : new ApiError(0, "Something went wrong. Please try again.");
                    if (apiError.status === 401) {
                        signOut();
                        return;
                    }
                    if (apiError.isAccessUnavailable && autoRetries < ACCESS_AUTO_RETRIES && !controller.signal.aborted) {
                        autoRetries += 1;
                        setState((previous) => ({ status: "error", data: previous.data, error: apiError.withMessage(ACCESS_RETRYING_MESSAGE) }));
                        retryTimer = setTimeout(run, accessRetryDelaySeconds(apiError.retryAfterSeconds) * 1000);
                        return;
                    }
                    setState((previous) => ({ status: "error", data: previous.data, error: apiError }));
                });
        };
        run();
        return () => {
            controller.abort();
            if (retryTimer !== undefined) clearTimeout(retryTimer);
        };
        // `load` is recreated on every render; `key` identifies the request.
    }, [key, token, attempt, syncVersion, signOut]);

    const reload = useCallback(() => setAttempt((n) => n + 1), []);
    return { ...state, reload };
}
