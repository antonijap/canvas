// What a failed move to a Cloud says: the file, the cause, how much of it uploaded and when to try again. And the
// fallback for hosts from before moves skipped the per-minute limit: wait for the window and send the request again.

export interface MoveProgress { blobs: number; totalBlobs: number; bytes: number; totalBytes: number }
export interface MoveFailure {
    /** The local file's name, without .canvas. */
    name: string;
    /** The refusal or error as the Cloud or the move said it. */
    message: string;
    code?: string;
    status?: number;
    /** Which limit: "minute" or an hourly transfer kind. */
    limit?: string;
    retryAfterSec?: number;
    progress?: MoveProgress;
}

const mb = (bytes: number) => bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${Math.round(bytes / 1024 / 1024)} MB`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "45 s", "3 min": a wait in words. */
export function waitText(sec: number): string {
    return sec < 90 ? `${Math.max(1, Math.round(sec))} s` : `${Math.ceil(sec / 60)} min`;
}

export function isMinuteLimit(f: Pick<MoveFailure, 'status' | 'code' | 'limit' | 'message'>): boolean {
    return f.status === 429 && f.code === 'quota' && (f.limit === 'minute' || /in one minute/i.test(f.message));
}

/** One toast line, e.g. 'Could not move "Large": too many requests ... Uploaded 120 of 250 media files ... Try again in 40 s. Your local file is kept.' */
export function moveFailureText(f: MoveFailure): string {
    const minute = isMinuteLimit(f), hourly = f.code === 'transfer_quota';
    // The host's own sentence names the limit; drop its "Try again" so the line says it once, at the end.
    let cause = f.message.replace(/\s*Try again in [^.]*\.?\s*$/i, '').replace(/[.\s]+$/, '');
    if (minute) cause = 'The Cloud allows 120 requests a minute and this move went over it';
    else if (hourly && !/\(/.test(cause)) cause = 'The Cloud’s hourly file transfer limit was reached';
    const parts = [`Could not move “${f.name}”: ${cause}.`];
    const p = f.progress;
    if (p && p.totalBlobs > 0) {
        parts.push(p.blobs >= p.totalBlobs
            ? `All ${plural(p.totalBlobs, 'media file')} (${mb(p.totalBytes)}) uploaded before it stopped.`
            : `Uploaded ${p.blobs} of ${plural(p.totalBlobs, 'media file')} (${mb(p.bytes)} of ${mb(p.totalBytes)}) before it stopped.`);
    }
    if (f.retryAfterSec && f.retryAfterSec > 0) parts.push(`Try again in ${waitText(f.retryAfterSec)}.`);
    else if (minute) parts.push('Try again in a minute.');
    else if (hourly) parts.push('Try again within the hour.');
    parts.push('Your local file is kept.');
    return parts.join(' ');
}

/**
 * Sends a request again after a per-minute refusal from an older host, waiting for its Retry-After or the window.
 * Newer hosts never refuse a move's requests this way, so this only waits on hosts that still count them.
 */
export async function retryOnMinuteLimit<T>(send: () => Promise<T>, opts: {
    sleep?: (ms: number) => Promise<void>;
    tries?: number;
    failure: (error: unknown) => (Pick<MoveFailure, 'status' | 'code' | 'limit' | 'message' | 'retryAfterSec'> | null);
}): Promise<T> {
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
    const tries = opts.tries ?? 5;
    for (let attempt = 1; ; attempt++) {
        try { return await send(); }
        catch (error) {
            const f = opts.failure(error);
            if (!f || !isMinuteLimit(f) || attempt >= tries) throw error;
            await sleep(Math.min(61, Math.max(1, f.retryAfterSec ?? 60)) * 1000 + 250);
        }
    }
}
