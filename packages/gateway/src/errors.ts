/** Thrown anywhere while handling a request. `app.onError` turns it into the response. */
export class HttpError extends Error {
    constructor(
        readonly status: 401 | 403 | 404 | 429 | 502 | 503 | 504,
        message: string,
        readonly headers: Record<string, string> = {},
    ) {
        super(message);
        this.name = new.target.name;
    }
}

export class UnauthorizedError extends HttpError {
    constructor() {
        super(401, 'Unauthorized', { 'WWW-Authenticate': 'Bearer' });
    }
}

export class ForbiddenError extends HttpError {
    constructor() {
        super(403, 'Forbidden');
    }
}

export class NotFoundError extends HttpError {
    constructor() {
        super(404, 'Not Found');
    }
}

export class TooManyRequestsError extends HttpError {
    constructor(retryAfterSeconds: number) {
        super(429, 'Too Many Requests', { 'Retry-After': String(retryAfterSeconds) });
    }
}

export class BadGatewayError extends HttpError {
    constructor() {
        super(502, 'Bad Gateway');
    }
}

export class ServiceUnavailableError extends HttpError {
    constructor() {
        super(503, 'Service Unavailable');
    }
}

export class GatewayTimeoutError extends HttpError {
    constructor() {
        super(504, 'Gateway Timeout');
    }
}
