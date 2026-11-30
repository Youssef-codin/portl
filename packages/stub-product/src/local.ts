import { handler } from './handler.ts';
import { type StubCredentials, verifySigV4 } from './sigv4.ts';

/** A function URL with AWS_IAM auth, as a fetch handler: unsigned requests never reach the code. */
export function createLocalStub(credentials: StubCredentials) {
    return async (request: Request): Promise<Response> => {
        const body = await request.arrayBuffer();
        if (!(await verifySigV4(request, body, credentials))) {
            return Response.json({ Message: 'Forbidden' }, { status: 403 });
        }
        const url = new URL(request.url);
        const result = await handler({
            rawPath: url.pathname,
            rawQueryString: url.search.slice(1),
            headers: Object.fromEntries(request.headers),
            requestContext: { http: { method: request.method } },
            body: body.byteLength ? Buffer.from(body).toString('base64') : undefined,
            isBase64Encoded: body.byteLength > 0,
        });
        return new Response(result.body, { status: result.statusCode, headers: result.headers });
    };
}
