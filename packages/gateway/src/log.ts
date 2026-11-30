// Never the message or the whole object: those can carry the request URL, headers or token contents.
export function describeError(error: unknown): string {
    if (!(error instanceof Error)) return typeof error;
    const code = 'code' in error && typeof error.code === 'string' ? ` ${error.code}` : '';
    const frames = (error.stack ?? '').split('\n').filter((line) => line.startsWith('    at '));
    return [`${error.name}${code}`, ...frames].join('\n');
}

/** Query strings are never logged. A password-reset token is also part of the path. */
export function loggedPath(pathname: string): string {
    return pathname.replace(/^(\/auth\/reset-password\/).+/, '$1[redacted]');
}
