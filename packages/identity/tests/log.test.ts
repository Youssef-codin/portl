import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from 'bun:test';
import { logLibraryMessage } from '../src/log.ts';

let error: Mock<typeof console.error>;
let warn: Mock<typeof console.warn>;

beforeEach(() => {
    error = spyOn(console, 'error').mockImplementation(() => {});
    warn = spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
    error.mockRestore();
    warn.mockRestore();
});

describe('library messages', () => {
    test.each([
        ['an email address', 'User foo@x.com not found', 'User [redacted] not found'],
        ['a quoted email address', 'No user "foo@x.com".', 'No user [redacted]'],
        ['a token', 'Session 9fQ2mZr7LkXc4TnB8vYp1HsJd6WgAe3U expired', 'Session [redacted] expired'],
        ['anything after a colon', 'Invalid origin: https://untrusted.example', 'Invalid origin'],
        ['anything after a line break', 'Failed\nforged line', 'Failed'],
    ])('leave out %s', (_, message, printed) => {
        logLibraryMessage('error', message);
        expect(error.mock.calls).toEqual([[`[identity] error: ${printed}`]]);
    });

    test('drop arguments that are not errors', () => {
        logLibraryMessage('error', 'Sign-in failed', { email: 'foo@x.com' }, 'foo@x.com');
        expect(error.mock.calls).toEqual([['[identity] error: Sign-in failed']]);
    });

    test('go to the console method for their level', () => {
        logLibraryMessage('warn', 'Social provider is missing clientId');
        expect(warn.mock.calls).toEqual([['[identity] warn: Social provider is missing clientId']]);
        expect(error.mock.calls).toEqual([]);
    });
});
