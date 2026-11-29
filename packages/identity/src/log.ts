// Never print a caught object whole: Postgres errors quote the failing row in `detail`, which for a
// session or account insert is the session token or password hash.
export function describeError(error: unknown): string {
    if (!(error instanceof Error)) return typeof error;
    const code = 'code' in error && typeof error.code === 'string' ? ` ${error.code}` : '';
    // The message can quote input values too, so keep only the stack frames under it.
    const frames = (error.stack ?? '').split('\n').filter((line) => line.startsWith('    at '));
    return [`${error.name}${code}`, ...frames].join('\n');
}

export function logLibraryMessage(level: string, message: unknown, ...args: unknown[]): void {
    // Better Auth puts request values into messages after a colon ("Invalid callbackURL: <url>"), and
    // a URL can carry a token, so nothing from the first colon or line break on is printed.
    const parts = [typeof message === 'string' ? message.split(/[:\r\n]/, 1)[0] : describeError(message)];
    for (const arg of args) {
        if (arg instanceof Error) parts.push(describeError(arg));
    }
    console.error(`[identity] ${level}: ${parts.join(' ')}`);
}
