import { describeError } from './log.ts';

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export const readBody = async (request: Request) =>
    request.method === 'GET' || request.method === 'HEAD' ? undefined : request.arrayBuffer();

export async function send(
    url: string,
    init: { method: string; headers: Headers; body: ArrayBuffer | undefined },
    responseHeaders: (headers: Headers) => Headers,
    timeoutMs: number,
): Promise<Response> {
    // Cleared once headers arrive, so a slow response body is not cut off.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(url, {
            ...init,
            signal: controller.signal,
            // Following one would resend the request, signature or session included, elsewhere.
            redirect: 'manual',
            // Pass the bytes through, so Content-Encoding and Content-Length stay true.
            decompress: false,
        });
        return new Response(NULL_BODY_STATUSES.has(response.status) ? null : response.body, {
            status: response.status,
            headers: responseHeaders(response.headers),
        });
    } catch (error) {
        const timedOut = controller.signal.aborted;
        console.error(`[gateway] ${new URL(url).host}: ${timedOut ? 'timed out' : describeError(error)}`);
        return timedOut
            ? Response.json({ message: 'Gateway Timeout' }, { status: 504 })
            : Response.json({ message: 'Bad Gateway' }, { status: 502 });
    } finally {
        clearTimeout(timer);
    }
}
