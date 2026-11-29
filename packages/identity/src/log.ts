// Never print a caught object whole: Postgres errors quote the failing row in `detail`, which for a
// session or account insert is the session token or password hash.
export function describeError(error: unknown): string {
    if (!(error instanceof Error)) return typeof error;
    const code = 'code' in error && typeof error.code === 'string' ? ` ${error.code}` : '';
    // The message can quote input values too, so keep only the stack frames under it.
    const frames = (error.stack ?? '').split('\n').filter((line) => line.startsWith('    at '));
    return [`${error.name}${code}`, ...frames].join('\n');
}

// An email address, or any run long enough to be a token or a hash.
const SENSITIVE = /\S*@\S*|\S{20,}/g;

export function logLibraryMessage(level: string, message: unknown, ...args: unknown[]): void {
    // Better Auth puts request values into messages, mostly after a colon ("Invalid callbackURL: <url>")
    // but not always, so the tail is cut and what is left is redacted too.
    const parts = [
        typeof message === 'string'
            ? message.split(/[:\r\n]/, 1)[0]?.replace(SENSITIVE, '[redacted]')
            : describeError(message),
    ];
    for (const arg of args) {
        if (arg instanceof Error) parts.push(describeError(arg));
    }
    const write = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
    write(`[identity] ${level}: ${parts.join(' ')}`);
}
