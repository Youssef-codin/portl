import { afterAll, beforeAll, expect, test } from 'bun:test';
import { DEMO_EMAIL } from '../src/demo.ts';
import { createHarness, type Harness, PASSWORD } from './harness.ts';

let identity: Harness;
let demo: Record<string, string>;
let other: Record<string, string>;

beforeAll(async () => {
    identity = await createHarness();
    demo = (await identity.startSession('sign-up', DEMO_EMAIL)).headers;
    other = (await identity.startSession('sign-up', 'sara@example.com')).headers;
});
afterAll(() => identity.close());

const CHANGES: [string, unknown][] = [
    ['/auth/change-password', { currentPassword: PASSWORD, newPassword: 'taken over by a visitor' }],
    ['/auth/update-user', { name: 'Someone else' }],
    ['/auth/list-sessions', undefined],
    ['/auth/revoke-other-sessions', {}],
    ['/auth/revoke-sessions', {}],
];

test.each(CHANGES)('the demo account may not use %s', async (path, body) => {
    const response = await identity.call(path, { headers: demo, body });
    expect(response.status).toBe(403);
});

test.each(CHANGES)('anyone else may use %s', async (path, body) => {
    const response = await identity.call(path, { headers: other, body });
    expect(response.status).toBe(200);
});

test('the demo account can be used, and signed in to and out of', async () => {
    const { headers } = await identity.startSession('sign-in', DEMO_EMAIL);
    const opened = await identity.call('/auth/open-product', { headers, body: { product: 'topr' } });
    expect(opened.status).toBe(200);
    expect((await identity.call('/auth/token', { headers })).status).toBe(200);
    expect((await identity.call('/auth/sign-out', { headers, body: {} })).status).toBe(200);
});
