import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Destination } from '../src/api.ts';
import { DEMO } from '../src/demo.ts';
import { navigation } from '../src/navigation.ts';
import { createAppRouter } from '../src/router.tsx';

const RETURN_TO = 'https://blndr.example.com/where?tab=2';
/** What identity answers with: normalised, so a test can tell it apart from what the address bar held. */
const CHECKED = 'https://blndr.example.com/where?tab=2&checked';
const QUERY = new URLSearchParams({ product: 'blndr', return_to: RETURN_TO }).toString();
const SARA = { name: 'Sara', email: 'sara@example.com' };

interface Call {
    method: string;
    path: string;
    search: URLSearchParams;
    body: unknown;
}

type Handler = (call: Call) => Response | undefined;

let calls: Call[];
let leave: ReturnType<typeof spyOn<typeof navigation, 'leave'>>;
let replace: ReturnType<typeof spyOn<typeof navigation, 'replace'>>;
const realFetch = globalThis.fetch;

beforeEach(() => {
    calls = [];
    leave = spyOn(navigation, 'leave').mockImplementation(() => {});
    replace = spyOn(navigation, 'replace').mockImplementation(() => {});
});
afterEach(() => {
    globalThis.fetch = realFetch;
    leave.mockRestore();
    replace.mockRestore();
});

function destination(changes: Partial<Destination> = {}): Destination {
    return {
        product: 'blndr',
        productName: 'Blndr',
        returnTo: CHECKED,
        user: null,
        opened: false,
        google: false,
        ...changes,
    };
}

/** Renders the app at `path`, with identity played by `handler` and by the defaults after it. */
function renderAt(path: string, dest: Destination | 'bad', handler: Handler = () => undefined) {
    const fake = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(String(input), 'http://localhost:3000');
        const call = {
            method: init?.method ?? 'GET',
            path: url.pathname,
            search: url.searchParams,
            body: init?.body ? JSON.parse(String(init.body)) : undefined,
        };
        calls.push(call);
        const answer = handler(call);
        if (answer) return answer;
        if (url.pathname === '/account/api/destination') {
            return dest === 'bad'
                ? Response.json({ error: 'bad_destination' }, { status: 400 })
                : Response.json(dest);
        }
        if (url.pathname === '/account/api/products') {
            return Response.json({
                products: [
                    { product: 'topr', name: 'topr', origin: 'https://topr.example.com' },
                    { product: 'blndr', name: 'Blndr', origin: 'https://blndr.example.com' },
                ],
            });
        }
        if (url.pathname === '/account/api/open') return Response.json({ returnTo: CHECKED });
        return Response.json({}, { status: 200 });
    };
    globalThis.fetch = Object.assign(fake, { preconnect: realFetch.preconnect });

    const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
    render(<RouterProvider router={router} />);
    return userEvent.setup();
}

const posts = (path: string) => calls.filter((call) => call.method === 'POST' && call.path === path);

describe('sign-in', () => {
    test('asks a signed-out user for their email and password', async () => {
        renderAt(`/account/sign-in?${QUERY}`, destination());
        expect(await screen.findByRole('heading', { name: 'Sign in to continue to Blndr' })).toBeDefined();
        expect(screen.getByText('blndr.example.com')).toBeDefined();
        expect(screen.queryByRole('button', { name: /Google/ })).toBeNull();
        expect(calls[0]?.path).toBe('/account/api/destination');
    });

    test('passes product and return_to to identity exactly as given', async () => {
        renderAt(`/account/sign-in?${QUERY}`, destination());
        await screen.findByRole('heading', { name: /Sign in/ });
        const asked = calls.find((call) => call.path === '/account/api/destination');
        expect(asked?.search.get('product')).toBe('blndr');
        expect(asked?.search.get('return_to')).toBe(RETURN_TO);
    });

    test('signs in, opens the product and leaves for the URL identity sent', async () => {
        const user = renderAt(`/account/sign-in?${QUERY}`, destination());
        await user.type(await screen.findByLabelText('Email'), 'sara@example.com');
        await user.type(screen.getByLabelText('Password'), 'correct horse');
        await user.click(screen.getByRole('button', { name: 'Continue to Blndr' }));

        await waitFor(() => expect(leave).toHaveBeenCalledWith(CHECKED));
        expect(posts('/auth/sign-in/email')[0]?.body).toEqual({
            email: 'sara@example.com',
            password: 'correct horse',
        });
        expect(posts('/account/api/open')[0]?.body).toEqual({ product: 'blndr', return_to: CHECKED });
    });

    test('fills in the demo account for topr, and signs in only when asked', async () => {
        const topr = destination({ product: 'topr', productName: 'topr' });
        const user = renderAt(`/account/sign-in?${QUERY}&demo=1`, topr);
        const button = await screen.findByRole('button', { name: 'Continue to topr' });
        expect(posts('/auth/sign-in/email')).toHaveLength(0);
        await user.click(button);
        await waitFor(() => expect(leave).toHaveBeenCalledWith(CHECKED));
        expect(posts('/auth/sign-in/email')[0]?.body).toEqual(DEMO);
    });

    test('has no demo account for another product', async () => {
        renderAt(`/account/sign-in?${QUERY}&demo=1`, destination());
        expect(await screen.findByLabelText<HTMLInputElement>('Email')).toHaveProperty('value', '');
    });

    test('says so when the password is wrong, and stays', async () => {
        const user = renderAt(`/account/sign-in?${QUERY}`, destination(), (call) =>
            call.path === '/auth/sign-in/email' ? Response.json({}, { status: 401 }) : undefined,
        );
        await user.type(await screen.findByLabelText('Email'), 'sara@example.com');
        await user.type(screen.getByLabelText('Password'), 'wrong');
        await user.click(screen.getByRole('button', { name: 'Continue to Blndr' }));

        expect((await screen.findByRole('alert')).textContent).toContain(
            "That email and password don't match",
        );
        expect(posts('/account/api/open')).toEqual([]);
        expect(leave).not.toHaveBeenCalled();
    });

    test('checks the fields before calling identity', async () => {
        const user = renderAt(`/account/sign-in?${QUERY}`, destination());
        await user.click(await screen.findByRole('button', { name: 'Continue to Blndr' }));

        expect(await screen.findByText('Enter a valid email address.')).toBeDefined();
        expect(screen.getByText('Enter your password.')).toBeDefined();
        expect(posts('/auth/sign-in/email')).toEqual([]);
    });

    test('shows a general message when identity fails', async () => {
        const user = renderAt(`/account/sign-in?${QUERY}`, destination(), (call) =>
            call.path === '/auth/sign-in/email' ? Response.json({}, { status: 500 }) : undefined,
        );
        await user.type(await screen.findByLabelText('Email'), 'sara@example.com');
        await user.type(screen.getByLabelText('Password'), 'pw');
        await user.click(screen.getByRole('button', { name: 'Continue to Blndr' }));

        expect((await screen.findByRole('alert')).textContent).toContain('Something went wrong');
        expect(leave).not.toHaveBeenCalled();
    });
});

describe('already signed in', () => {
    test('goes straight back when the user already uses the product', async () => {
        renderAt(`/account/sign-in?${QUERY}`, destination({ user: SARA, opened: true }));
        await waitFor(() => expect(replace).toHaveBeenCalledWith(CHECKED));
        expect(posts('/account/api/open')).toEqual([]);
    });

    test('offers "Continue as" and opens the product only when it is clicked', async () => {
        const user = renderAt(`/account/sign-in?${QUERY}`, destination({ user: SARA }));
        const button = await screen.findByRole('button', { name: 'Continue as sara@example.com' });
        expect(posts('/account/api/open')).toEqual([]);

        await user.click(button);
        await waitFor(() => expect(leave).toHaveBeenCalledWith(CHECKED));
        expect(posts('/account/api/open')).toHaveLength(1);
    });

    test('can use a different account', async () => {
        const user = renderAt(`/account/sign-in?${QUERY}`, destination({ user: SARA }));
        await user.click(await screen.findByRole('link', { name: 'Use a different account' }));
        expect(await screen.findByRole('heading', { name: 'Sign in to continue to Blndr' })).toBeDefined();
        expect(replace).not.toHaveBeenCalled();
    });
});

describe('a bad link', () => {
    test("explains it and links to each product's own address", async () => {
        renderAt(`/account/sign-in?product=blndr&return_to=https://evil.example/`, 'bad');
        expect(await screen.findByRole('heading', { name: "This link can't be used" })).toBeDefined();
        const link = await screen.findByRole('link', { name: 'Go to Blndr' });
        expect(link.getAttribute('href')).toBe('https://blndr.example.com');
        expect(leave).not.toHaveBeenCalled();
        expect(replace).not.toHaveBeenCalled();
    });

    test('is what an unknown page shows', async () => {
        renderAt('/account/somewhere', destination());
        expect(await screen.findByRole('heading', { name: "This link can't be used" })).toBeDefined();
    });
});

describe('sign-up', () => {
    test('creates the account, opens the product and leaves', async () => {
        const user = renderAt(`/account/sign-up?${QUERY}`, destination());
        await user.type(await screen.findByLabelText('Name'), 'Sara');
        await user.type(screen.getByLabelText('Email'), 'sara@example.com');
        await user.type(screen.getByLabelText('Password'), 'long enough');
        await user.click(screen.getByRole('button', { name: 'Create account and continue to Blndr' }));

        await waitFor(() => expect(leave).toHaveBeenCalledWith(CHECKED));
        expect(posts('/auth/sign-up/email')[0]?.body).toEqual({
            name: 'Sara',
            email: 'sara@example.com',
            password: 'long enough',
        });
    });

    test('says when the email is taken', async () => {
        const user = renderAt(`/account/sign-up?${QUERY}`, destination(), (call) =>
            call.path === '/auth/sign-up/email'
                ? Response.json({ code: 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL' }, { status: 422 })
                : undefined,
        );
        await user.type(await screen.findByLabelText('Name'), 'Sara');
        await user.type(screen.getByLabelText('Email'), 'sara@example.com');
        await user.type(screen.getByLabelText('Password'), 'long enough');
        await user.click(screen.getByRole('button', { name: /Create account/ }));

        expect((await screen.findByRole('alert')).textContent).toContain("There's already a portl account");
        expect(leave).not.toHaveBeenCalled();
    });

    test('wants at least 8 characters before calling identity', async () => {
        const user = renderAt(`/account/sign-up?${QUERY}`, destination());
        await user.type(await screen.findByLabelText('Name'), 'Sara');
        await user.type(screen.getByLabelText('Email'), 'sara@example.com');
        await user.type(screen.getByLabelText('Password'), 'short');
        await user.click(screen.getByRole('button', { name: /Create account/ }));

        expect(await screen.findByText('Use at least 8 characters for your password.')).toBeDefined();
        expect(posts('/auth/sign-up/email')).toEqual([]);
    });
});

describe('sign-out', () => {
    test('goes straight back when nobody is signed in', async () => {
        renderAt(`/account/sign-out?${QUERY}`, destination());
        await waitFor(() => expect(replace).toHaveBeenCalledWith(CHECKED));
        expect(posts('/auth/sign-out')).toEqual([]);
    });

    test('signs out only when asked, then goes back', async () => {
        const user = renderAt(`/account/sign-out?${QUERY}`, destination({ user: SARA }));
        const button = await screen.findByRole('button', { name: 'Sign out everywhere in this browser' });
        expect(posts('/auth/sign-out')).toEqual([]);

        await user.click(button);
        await waitFor(() => expect(leave).toHaveBeenCalledWith(CHECKED));
        expect(posts('/auth/sign-out')).toHaveLength(1);
    });

    test('can go back signed in', async () => {
        renderAt(`/account/sign-out?${QUERY}`, destination({ user: SARA }));
        const link = await screen.findByRole('link', { name: 'Stay signed in and go back to Blndr' });
        expect(link.getAttribute('href')).toBe(CHECKED);
    });
});

describe('Google', () => {
    test('sends the user to Google and back to the sign-in page', async () => {
        const google = 'https://accounts.google.com/o/oauth2/v2/auth?state=x';
        const user = renderAt(`/account/sign-in?${QUERY}`, destination({ google: true }), (call) =>
            call.path === '/auth/sign-in/social' ? Response.json({ url: google, redirect: true }) : undefined,
        );
        await user.click(await screen.findByRole('button', { name: 'Continue with Google' }));

        await waitFor(() => expect(leave).toHaveBeenCalledWith(google));
        const back = new URLSearchParams({ product: 'blndr', return_to: CHECKED });
        expect(posts('/auth/sign-in/social')[0]?.body).toEqual({
            provider: 'google',
            callbackURL: `/account/sign-in?${back}`,
            errorCallbackURL: `/account/sign-in?${back}&error=google`,
        });
    });

    test('says so when Google sign-in failed', async () => {
        renderAt(`/account/sign-in?${QUERY}&error=google`, destination({ google: true }));
        expect((await screen.findByRole('alert')).textContent).toContain(
            "Signing in with Google didn't work",
        );
    });
});
