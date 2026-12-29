import {
    createRootRoute,
    createRoute,
    createRouter,
    Outlet,
    type RouterHistory,
} from '@tanstack/react-router';
import { useEffect } from 'react';
import * as z from 'zod';
import { type Destination, loadDestination } from './api.ts';
import { navigation } from './navigation.ts';
import { BadLinkPage, ContinuePage, ErrorPage, SignInPage, SignOutPage, SignUpPage } from './pages.tsx';

const SearchSchema = z.object({
    product: z.string().optional().catch(undefined),
    return_to: z.string().optional().catch(undefined),
    switch: z.string().optional().catch(undefined),
    error: z.string().optional().catch(undefined),
    demo: z.string().optional().catch(undefined),
});

function GoBack({ dest }: { dest: Destination }) {
    useEffect(() => navigation.replace(dest.returnTo), [dest.returnTo]);
    return null;
}

const rootRoute = createRootRoute({ component: Outlet, notFoundComponent: BadLinkPage });

const destinationRoute = (path: '/sign-in' | '/sign-up' | '/sign-out') =>
    ({
        getParentRoute: () => rootRoute,
        path,
        validateSearch: SearchSchema,
        loaderDeps: ({ search }: { search: z.infer<typeof SearchSchema> }) => ({
            product: search.product,
            return_to: search.return_to,
        }),
        loader: ({ deps }: { deps: { product?: string; return_to?: string } }) => loadDestination(deps),
        // Whether the user is signed in can change between visits, so nothing is reused.
        staleTime: 0,
        gcTime: 0,
    }) as const;

const signInRoute = createRoute({
    ...destinationRoute('/sign-in'),
    component: function SignIn() {
        const dest = signInRoute.useLoaderData();
        const search = signInRoute.useSearch();
        if (!dest) return <BadLinkPage />;
        if (dest.user && !search.switch) {
            // Spec: signed in and already using the product, so no page at all.
            if (dest.opened) return <GoBack dest={dest} />;
            return <ContinuePage dest={dest} user={dest.user} />;
        }
        const demo = dest.product === 'topr' && search.demo !== undefined;
        return <SignInPage dest={dest} googleFailed={search.error !== undefined} demo={demo} />;
    },
});

const signUpRoute = createRoute({
    ...destinationRoute('/sign-up'),
    component: function SignUp() {
        const dest = signUpRoute.useLoaderData();
        return dest ? <SignUpPage dest={dest} /> : <BadLinkPage />;
    },
});

const signOutRoute = createRoute({
    ...destinationRoute('/sign-out'),
    component: function SignOut() {
        const dest = signOutRoute.useLoaderData();
        if (!dest) return <BadLinkPage />;
        if (!dest.user) return <GoBack dest={dest} />;
        return <SignOutPage dest={dest} user={dest.user} />;
    },
});

const routeTree = rootRoute.addChildren([signInRoute, signUpRoute, signOutRoute]);

export function createAppRouter(history: RouterHistory) {
    return createRouter({
        routeTree,
        history,
        basepath: '/account',
        // Plain query strings, as products write them. The default parses values as JSON.
        parseSearch: (search) => Object.fromEntries(new URLSearchParams(search)),
        stringifySearch: (search) => {
            const entries = Object.entries(search).filter(
                (entry): entry is [string, string] => typeof entry[1] === 'string',
            );
            return entries.length ? `?${new URLSearchParams(entries)}` : '';
        },
        defaultErrorComponent: ErrorPage,
    });
}

declare module '@tanstack/react-router' {
    interface Register {
        router: ReturnType<typeof createAppRouter>;
    }
}
