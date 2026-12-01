// Minimal JSON client for the EmlynkWABot backend. Requests are same-origin:
// in production Express serves this app, in development Vite proxies /auth and /api.
//
// Authentication: the current Supabase access token as Authorization: Bearer
// (no cookie is used or sent). AuthProvider keeps the token current, including
// after Supabase refreshes it; a page may also pass one explicitly.

let currentAccessToken: string | null = null;

export function setApiAccessToken(token: string | null): void {
    currentAccessToken = token;
}

function authorizationToken(token?: string): string | null {
    return token || currentAccessToken;
}

// fieldErrors: a 400 with { errors: [{ field, message }] } (the server's
// validation), so a form can mark the fields to fix.
export type FieldError = { field: string; message: string };

// 503 ACCESS_UNAVAILABLE: the backend's permission gate could not determine access right now
// (src/middleware: temporary, never a denial). Not a sign-out and not a generic failure; the
// texts below are what every screen shows for it.
export const ACCESS_UNAVAILABLE_CODE = "ACCESS_UNAVAILABLE";
export const ACCESS_UNAVAILABLE_MESSAGE = "Access check temporarily unavailable. Please try again in a moment.";
export const ACCESS_RETRYING_MESSAGE = "Access check temporarily unavailable, retrying…";
// Automatic retry of a READ only (a write is never repeated silently): this many retries, then the
// message stays with a manual retry.
export const ACCESS_AUTO_RETRIES = 3;
export const ACCESS_RETRY_DEFAULT_SECONDS = 5;
export const ACCESS_RETRY_MIN_SECONDS = 1;
export const ACCESS_RETRY_MAX_SECONDS = 30;

// Retry-After: delay-seconds (a non-negative integer) or an HTTP date. Anything else -> undefined.
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 64) return undefined;
    if (/^\d+$/.test(trimmed)) {
        const seconds = Number(trimmed);
        return Number.isSafeInteger(seconds) ? seconds : undefined;
    }
    // An HTTP date always names a weekday and a GMT time; a bare number or other text is not one.
    if (!/^[A-Za-z]{3},\s/.test(trimmed)) return undefined;
    const at = Date.parse(trimmed);
    if (Number.isNaN(at)) return undefined;
    return Math.max(0, Math.ceil((at - now) / 1000));
}

// The delay before an automatic read retry: Retry-After when usable, else 5 s, clamped to 1-30 s.
export function accessRetryDelaySeconds(retryAfterSeconds: number | undefined): number {
    const seconds = typeof retryAfterSeconds === "number" && Number.isFinite(retryAfterSeconds) ? retryAfterSeconds : ACCESS_RETRY_DEFAULT_SECONDS;
    return Math.min(ACCESS_RETRY_MAX_SECONDS, Math.max(ACCESS_RETRY_MIN_SECONDS, seconds));
}

export class ApiError extends Error {
    readonly status: number;
    readonly resetTime?: Date;
    readonly fieldErrors: FieldError[];
    // A machine code from the server (e.g. IMPORT_ALREADY_ACTIVE on a 409, ACCESS_UNAVAILABLE on a 503)
    // and, for the import API, the details to act on it (import id, committed chunks); undefined elsewhere.
    readonly code?: string;
    readonly details?: Record<string, unknown>;
    // Retry-After in seconds as sent by the server (unclamped); undefined when absent or invalid.
    readonly retryAfterSeconds?: number;

    constructor(status: number, message: string, resetTime?: Date, fieldErrors: FieldError[] = [], code?: string, details?: Record<string, unknown>, retryAfterSeconds?: number) {
        super(message);
        this.name = "ApiError";
        this.status = status;
        this.resetTime = resetTime;
        this.fieldErrors = fieldErrors;
        this.code = code;
        this.details = details;
        this.retryAfterSeconds = retryAfterSeconds;
    }

    // The permission gate's temporary 503: retry later; never sign out.
    get isAccessUnavailable(): boolean {
        return this.status === 503 && this.code === ACCESS_UNAVAILABLE_CODE;
    }

    // The same error with another message (e.g. the "retrying" text while a read retries).
    withMessage(message: string): ApiError {
        return new ApiError(this.status, message, this.resetTime, this.fieldErrors, this.code, this.details, this.retryAfterSeconds);
    }
}

type RequestOptions = {
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    body?: unknown;
    signal?: AbortSignal;
    token?: string;
    // Extra request headers (e.g. Idempotency-Key). Never Authorization or Content-Type.
    headers?: Record<string, string>;
};

const FALLBACK_MESSAGE = "Something went wrong. Please try again.";

// The message an error response shows: the server's own for 4xx and 502, a generic one for other 5xx,
// and the calm access text for the permission gate's 503 ACCESS_UNAVAILABLE.
function errorMessageFor(status: number, data: ErrorData, fallbackFor5xx: (status: number) => boolean = (s) => s >= 500 && s !== 502): string {
    if (status === 503 && data.code === ACCESS_UNAVAILABLE_CODE) return ACCESS_UNAVAILABLE_MESSAGE;
    return fallbackFor5xx(status) ? FALLBACK_MESSAGE : data.message ?? FALLBACK_MESSAGE;
}
const retryAfterOf = (response: Response): number | undefined => parseRetryAfter(response.headers?.get?.("Retry-After") ?? null);

type ErrorData = { message: string | null; resetTime?: string; fieldErrors?: FieldError[]; code?: string; details?: Record<string, unknown> };
const isFieldError = (value: unknown): value is FieldError =>
    typeof (value as FieldError)?.field === "string" && typeof (value as FieldError)?.message === "string";
async function readErrorData(response: Response): Promise<ErrorData> {
    try {
        const data = (await response.json()) as { message?: unknown; resetTime?: unknown; errors?: unknown; code?: unknown; details?: unknown };
        const baseDetails = data?.details && typeof data.details === "object" && !Array.isArray(data.details) ? (data.details as Record<string, unknown>) : undefined;
        // 409 VISA_PREREQUISITES_MISSING / DOCUMENTS_MISSING: what is missing travels as `missing` (kept in details.missing).
        const rawMissing = (data as { missing?: unknown } | null)?.missing;
        const details = Array.isArray(rawMissing) ? { ...baseDetails, missing: rawMissing.slice(0, 20) } : baseDetails;
        return {
            message: typeof data?.message === "string" && data.message.length <= 200 ? data.message : null,
            resetTime: typeof data?.resetTime === "string" ? data.resetTime : undefined,
            fieldErrors: Array.isArray(data?.errors) ? data.errors.filter(isFieldError).slice(0, 50) : [],
            code: typeof data?.code === "string" && /^[A-Z_]{1,64}$/.test(data.code) ? data.code : undefined,
            details,
        };
    } catch {
        return { message: null };
    }
}

export async function apiRequest<T>(path: string, { method = "GET", body, signal, token, headers: extraHeaders }: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = { ...extraHeaders, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    const effectiveToken = authorizationToken(token);
    if (effectiveToken) {
        headers["Authorization"] = `Bearer ${effectiveToken}`;
    }

    let response: Response;
    try {
        response = await fetch(path, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
            credentials: "omit",
            cache: "no-store",
            signal,
        });
    } catch (error) {
        if ((error as Error)?.name === "AbortError") throw error;
        throw new ApiError(0, "Cannot reach the server. Check your connection and try again.");
    }

    if (!response.ok) {
        const data = await readErrorData(response);
        const message = errorMessageFor(response.status, data);
        throw new ApiError(response.status, message, data.resetTime ? new Date(data.resetTime) : undefined, response.status === 400 ? data.fieldErrors : [], data.code, data.details, retryAfterOf(response));
    }

    return (await response.json()) as T;
}

// A file sent straight to storage, to a signed upload URL the API issued for
// one object. The URL carries its own token, so no admin token or cookie is
// sent (the request leaves this origin), and the file never passes through
// the API.
export async function uploadToSignedUrl(url: string, file: Blob): Promise<void> {
    let response: Response;
    try {
        response = await fetch(url, { method: "PUT", headers: { "Content-Type": file.type }, body: file, credentials: "omit", cache: "no-store" });
    } catch {
        throw new ApiError(0, "The file could not be uploaded. Check your connection and try again.");
    }
    if (!response.ok) {
        const data = await readErrorData(response);
        const message = response.status === 413
            ? "The file is too large."
            : response.status >= 500 && response.status !== 502 ? FALLBACK_MESSAGE : data.message ?? FALLBACK_MESSAGE;
        throw new ApiError(response.status, message, data.resetTime ? new Date(data.resetTime) : undefined);
    }
}

// POST with a JSON body, answered by a file (a report). The file name comes from
// Content-Disposition (null when absent or unusable). Errors carry the server's
// message (4xx) like apiRequest; nothing from the body is logged.
export async function apiPostForFile(path: string, body: unknown, { signal, token }: Pick<RequestOptions, "signal" | "token"> = {}): Promise<{ blob: Blob; filename: string | null }> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const effectiveToken = authorizationToken(token);
    if (effectiveToken) headers["Authorization"] = `Bearer ${effectiveToken}`;

    let response: Response;
    try {
        response = await fetch(path, { method: "POST", headers, body: JSON.stringify(body), credentials: "omit", cache: "no-store", signal });
    } catch (error) {
        if ((error as Error)?.name === "AbortError") throw error;
        throw new ApiError(0, "Cannot reach the server. Check your connection and try again.");
    }
    if (!response.ok) {
        const data = await readErrorData(response);
        const message = errorMessageFor(response.status, data);
        throw new ApiError(response.status, message, data.resetTime ? new Date(data.resetTime) : undefined, [], data.code === ACCESS_UNAVAILABLE_CODE ? data.code : undefined, undefined, retryAfterOf(response));
    }
    return { blob: await response.blob(), filename: filenameFromDisposition(response.headers.get("Content-Disposition")) };
}

// GET answered by a file (a stored file, a ZIP), with the file name from Content-Disposition. Unlike
// apiRequestBlob, errors keep the server's code (e.g. ZIP_TOO_LARGE) and its 502 message.
export async function apiGetForFile(path: string, { signal, token }: Pick<RequestOptions, "signal" | "token"> = {}): Promise<{ blob: Blob; filename: string | null }> {
    const headers: Record<string, string> = {};
    const effectiveToken = authorizationToken(token);
    if (effectiveToken) headers["Authorization"] = `Bearer ${effectiveToken}`;

    let response: Response;
    try {
        response = await fetch(path, { headers, credentials: "omit", cache: "no-store", signal });
    } catch (error) {
        if ((error as Error)?.name === "AbortError") throw error;
        throw new ApiError(0, "Cannot reach the server. Check your connection and try again.");
    }
    if (!response.ok) {
        const data = await readErrorData(response);
        const message = errorMessageFor(response.status, data);
        throw new ApiError(response.status, message, data.resetTime ? new Date(data.resetTime) : undefined, [], data.code, undefined, retryAfterOf(response));
    }
    return { blob: await response.blob(), filename: filenameFromDisposition(response.headers.get("Content-Disposition")) };
}

function filenameFromDisposition(value: string | null): string | null {
    if (!value) return null;
    const encoded = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(value)?.[1];
    let name: string | undefined;
    if (encoded) {
        try { name = decodeURIComponent(encoded.trim()); } catch { name = undefined; }
    }
    name ??= /filename\s*=\s*"([^"]+)"/i.exec(value)?.[1] ?? /filename\s*=\s*([^;]+)/i.exec(value)?.[1]?.trim();
    // A bare file name only: no path, no control characters.
    const clean = name?.replace(/[\\/\u0000-\u001f]/g, "_").trim();
    return clean ? clean : null;
}

// Same rules as apiRequest, for a binary response (the review file preview).
export async function apiRequestBlob(path: string, { signal, token }: Pick<RequestOptions, "signal" | "token"> = {}): Promise<Blob> {
    const headers: Record<string, string> = {};
    const effectiveToken = authorizationToken(token);
    if (effectiveToken) {
        headers["Authorization"] = `Bearer ${effectiveToken}`;
    }

    let response: Response;
    try {
        response = await fetch(path, {
            headers,
            credentials: "omit",
            cache: "no-store",
            signal,
        });
    } catch (error) {
        if ((error as Error)?.name === "AbortError") throw error;
        throw new ApiError(0, "Cannot reach the server. Check your connection and try again.");
    }
    if (!response.ok) {
        const data = await readErrorData(response);
        const message = errorMessageFor(response.status, data, (s) => s >= 500);
        throw new ApiError(response.status, message, data.resetTime ? new Date(data.resetTime) : undefined, [], data.code === ACCESS_UNAVAILABLE_CODE ? data.code : undefined, undefined, retryAfterOf(response));
    }
    return response.blob();
}
