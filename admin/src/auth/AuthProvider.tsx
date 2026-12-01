import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Session } from "@supabase/supabase-js";
import { fetchCurrentUser, type AppUser } from "../api/auth";
import { ACCESS_AUTO_RETRIES, ACCESS_UNAVAILABLE_MESSAGE, accessRetryDelaySeconds, ApiError, setApiAccessToken } from "../api/client";
import { clearRememberedFilters } from "../hooks/rememberedFiltersStorage";
import { clearRememberChoice, endSessionIfBrowserWasClosed, getAuthClient, setRememberChoice, SupabaseConfigError } from "./supabaseClient";

export { canCorrectPoliceDates, canConfirmSubmittedChanges, canFilterOwnAllocations, canShareJobGroupForm, canAssignJobFromCandidatePage, canCreateJobTypes, canInviteUsers, canManageAllocations, canManageCandidates, canManageJobs, canManageMasterData, canVerifyCandidate, canVerifyDocuments, canViewCandidates, canViewJobs, canRegisterCandidates, canReview, canViewDashboard, invitableRoles, isAdmin, canImportCandidates } from "./roles";

// Supabase Auth owns the session; the backend owns the application user.
//   checking       the stored Supabase session (if any) is being checked
//   authenticated  a Supabase session whose application user is ACTIVE
//   anonymous      no usable session; `notice` says why when it isn't obvious
type AuthState =
    | { status: "checking"; user: null; token: null; notice: null }
    | { status: "authenticated"; user: AppUser; token: string; notice: null }
    | { status: "anonymous"; user: null; token: null; notice: string | null };

type AuthContextValue = AuthState & {
    // remember: keep the session after the browser closes (up to 30 days,
    // enforced by the backend); otherwise it ends when the browser closes.
    signIn: (email: string, password: string, remember?: boolean) => Promise<void>;
    signOut: () => Promise<void>;
    // Re-reads the application profile for the current session (after
    // completing an invitation, or a role change).
    refreshUser: () => Promise<void>;
};

export const ACCOUNT_NOT_ACTIVE_MESSAGE = "Your account is not active. Contact an administrator.";
// The server's message for an ACTIVE account whose role is not supported any more (a retired
// Manager not converted yet; src/middleware/requireActiveUser.js ROLE_NOT_SUPPORTED).
export const ROLE_NOT_SUPPORTED_MESSAGE = "Your account's role is no longer supported. Contact the Owner to update it.";
const INVALID_LOGIN_MESSAGE = "Invalid email or password";
const RATE_LIMITED_MESSAGE = "Too many sign-in attempts. Please try again later.";
const FALLBACK_MESSAGE = "Something went wrong. Please try again.";

const CHECKING: AuthState = { status: "checking", user: null, token: null, notice: null };
const anonymous = (notice: string | null = null): AuthState => ({ status: "anonymous", user: null, token: null, notice });

const AuthContext = createContext<AuthContextValue | null>(null);

// A Supabase sign-in error as the message the login page shows. Supabase
// answers invalid credentials and unknown emails alike, so nothing tells
// which one it was.
function signInError(error: { status?: number; code?: string }): ApiError {
    if (error.status === 429 || error.code === "over_request_rate_limit") return new ApiError(429, RATE_LIMITED_MESSAGE);
    if (error.status === 400 || error.code === "invalid_credentials") return new ApiError(401, INVALID_LOGIN_MESSAGE);
    return new ApiError(error.status ?? 0, FALLBACK_MESSAGE);
}

// Resolves after `ms`, or rejects with an AbortError when `signal` aborts first.
function waitFor(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const abortError = () => Object.assign(new Error("Aborted"), { name: "AbortError" });
        if (signal.aborted) return reject(abortError());
        const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
        const onAbort = () => { clearTimeout(timer); reject(abortError()); };
        signal.addEventListener("abort", onAbort, { once: true });
    });
}

export function AuthProvider({ children }: { children: ReactNode }) {
    const [state, setState] = useState<AuthState>(CHECKING);
    const stateRef = useRef(state);
    stateRef.current = state;

    const apply = useCallback((next: AuthState) => {
        // The signed-in user's session ended (sign-out here or in another tab, or expiry): their saved
        // list filters go with it.
        const previous = stateRef.current;
        if (previous.status === "authenticated" && (next.status !== "authenticated" || next.user.userId !== previous.user.userId)) {
            clearRememberedFilters(previous.user.userId);
        }
        setApiAccessToken(next.token);
        setState(next);
    }, []);

    // The application user behind a Supabase session. 401: Supabase no longer
    // accepts the session -> drop it here too. 403: a genuine session without
    // an ACTIVE application user (e.g. an invitation not completed yet), or one
    // whose role is no longer supported -> not signed in to the app; the
    // Supabase session is kept for the setup page. A 503 ACCESS_UNAVAILABLE (the
    // backend's temporary access check; /auth/me is not expected to send it) is
    // rethrown: it never ends a session, the caller decides. Anything else
    // (backend unreachable): not signed in, try again.
    const loadUser = useCallback(async (session: Session | null, signal?: AbortSignal): Promise<AuthState> => {
        if (!session) return anonymous();
        try {
            const user = await fetchCurrentUser(session.access_token, signal);
            return { status: "authenticated", user, token: session.access_token, notice: null };
        } catch (error) {
            if ((error as Error)?.name === "AbortError") throw error;
            if (error instanceof ApiError && error.isAccessUnavailable) throw error;
            if (error instanceof ApiError && error.status === 401) {
                await getAuthClient().signOut({ scope: "local" }).catch(() => {});
                return anonymous();
            }
            if (error instanceof ApiError && error.status === 403) {
                return anonymous(error.message === ROLE_NOT_SUPPORTED_MESSAGE ? ROLE_NOT_SUPPORTED_MESSAGE : ACCOUNT_NOT_ACTIVE_MESSAGE);
            }
            return anonymous(error instanceof ApiError ? error.message : FALLBACK_MESSAGE);
        }
    }, []);

    // The start-up profile load: a 503 ACCESS_UNAVAILABLE is retried (still "checking", the Supabase
    // session untouched) after Retry-After, a few times; if it persists, the same outcome as an
    // unreachable backend, with the access message (the Supabase session is kept, a reload restores it).
    const loadUserAtStartup = useCallback(async (session: Session | null, signal: AbortSignal): Promise<AuthState> => {
        for (let retries = 0; ; retries += 1) {
            try {
                return await loadUser(session, signal);
            } catch (error) {
                if (!(error instanceof ApiError && error.isAccessUnavailable)) throw error;
                if (retries >= ACCESS_AUTO_RETRIES) return anonymous(ACCESS_UNAVAILABLE_MESSAGE);
                await waitFor(accessRetryDelaySeconds(error.retryAfterSeconds) * 1000, signal);
            }
        }
    }, [loadUser]);

    // Restore the session on load (also one set up from an invite or recovery
    // link), and follow Supabase's session events afterwards. A session not
    // to be remembered is ended first if the browser was closed since.
    useEffect(() => {
        let auth;
        try {
            auth = getAuthClient();
        } catch (error) {
            apply(anonymous(error instanceof SupabaseConfigError ? error.message : FALLBACK_MESSAGE));
            return;
        }
        const controller = new AbortController();
        endSessionIfBrowserWasClosed(auth)
            .then(() => auth.getSession())
            .then(({ data }) => loadUserAtStartup(data.session, controller.signal))
            .then((next) => { if (!controller.signal.aborted) apply(next); })
            .catch((error: unknown) => { if ((error as Error)?.name !== "AbortError") apply(anonymous(FALLBACK_MESSAGE)); });

        const { data } = auth.onAuthStateChange((event, session) => {
            if (event === "SIGNED_OUT" || !session) {
                if (stateRef.current.status === "authenticated") apply(anonymous());
                return;
            }
            // A refreshed access token: same user, new token for API calls.
            const current = stateRef.current;
            if ((event === "TOKEN_REFRESHED" || event === "USER_UPDATED") && current.status === "authenticated") {
                apply({ ...current, token: session.access_token });
            }
        });
        return () => {
            controller.abort();
            data.subscription.unsubscribe();
        };
    }, [apply, loadUserAtStartup]);

    const signIn = useCallback(async (email: string, password: string, remember = false) => {
        const auth = getAuthClient();
        // The choice is recorded only for a successful sign-in (it is read on
        // the next start-up): a failed attempt must not leave "remember" behind
        // for a session that arrives later (an invite or recovery link).
        clearRememberChoice();
        const { data, error } = await auth.signInWithPassword({ email, password });
        if (error || !data.session) throw signInError(error ?? {});
        let next: AuthState;
        try {
            next = await loadUser(data.session);
        } catch (error) {
            // 503 ACCESS_UNAVAILABLE: not signed in to the app yet; the attempt is undone like any
            // other unusable sign-in, and the login page shows the access message (retry by hand).
            await auth.signOut({ scope: "local" }).catch(() => {});
            clearRememberChoice();
            apply(anonymous());
            throw error;
        }
        if (next.status !== "authenticated") {
            // Valid credentials but no usable application account: sign the
            // Supabase session out again and say why.
            await auth.signOut({ scope: "local" }).catch(() => {});
            clearRememberChoice();
            apply(anonymous());
            throw new ApiError(403, next.notice ?? ACCOUNT_NOT_ACTIVE_MESSAGE);
        }
        setRememberChoice(remember);
        apply(next);
    }, [apply, loadUser]);

    // Ends the Supabase session everywhere (refresh tokens revoked); the
    // local session is always cleared, even if Supabase can't be reached,
    // and so is the "Remember me" choice (sessionStore.removeItem).
    const signOut = useCallback(async () => {
        try {
            const auth = getAuthClient();
            const { error } = await auth.signOut();
            if (error) await auth.signOut({ scope: "local" });
        } catch {
            // best-effort: the local state is cleared below regardless
        }
        clearRememberChoice();
        apply(anonymous());
    }, [apply]);

    // A 503 ACCESS_UNAVAILABLE keeps the current session and user as they are; the error goes to the
    // caller, which shows its message (retry by hand).
    const refreshUser = useCallback(async () => {
        const { data } = await getAuthClient().getSession();
        apply(await loadUser(data.session));
    }, [apply, loadUser]);

    const value = useMemo<AuthContextValue>(() => ({ ...state, signIn, signOut, refreshUser }), [state, signIn, signOut, refreshUser]);
    return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
    const context = useContext(AuthContext);
    if (!context) throw new Error("useAuth must be used inside <AuthProvider>");
    return context;
}
