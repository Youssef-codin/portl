/** The parts of a function URL event (payload format 2.0) that the stub reads. */
export interface FunctionUrlEvent {
    rawPath: string;
    rawQueryString: string;
    headers: Record<string, string>;
    requestContext: { http: { method: string } };
    body?: string;
    isBase64Encoded: boolean;
}

export interface FunctionUrlResult {
    statusCode: number;
    headers: Record<string, string>;
    body: string;
}

export interface Echo {
    method: string;
    path: string;
    query: string;
    headers: Record<string, string>;
    body: string;
}

/** Echoes what a product receives. This is also the code to deploy as the stub Lambda. */
export async function handler(event: FunctionUrlEvent): Promise<FunctionUrlResult> {
    // The signature headers can include the caller's AWS session token: never echo them.
    const headers = Object.fromEntries(
        Object.entries(event.headers).filter(
            ([name]) => name !== 'authorization' && !name.startsWith('x-amz-'),
        ),
    );
    const body = event.body ?? '';
    const echo: Echo = {
        method: event.requestContext.http.method,
        path: event.rawPath,
        query: event.rawQueryString,
        headers,
        body: event.isBase64Encoded ? Buffer.from(body, 'base64').toString() : body,
    };
    return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(echo) };
}
