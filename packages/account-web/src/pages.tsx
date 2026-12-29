import { type AnyFieldApi, useForm } from '@tanstack/react-form';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import * as z from 'zod';
import {
    type Destination,
    loadProducts,
    MESSAGES,
    type Outcome,
    openProduct,
    type ProductLink,
    signIn,
    signOut,
    signUp,
    startGoogle,
} from './api.ts';
import { DEMO } from './demo.ts';
import { Alert, GoogleMark, Heading, Layout, ProductMark, Returning, Route, Who } from './layout.tsx';
import { navigation } from './navigation.ts';

const SOMETHING_WRONG = 'Something went wrong. Try again in a moment.';

const SignInSchema = z.object({
    email: z.email(MESSAGES.invalidEmail),
    password: z.string().min(1, 'Enter your password.'),
});

const SignUpSchema = z.object({
    name: z.string().trim().min(1, 'Enter your name.'),
    email: z.email(MESSAGES.invalidEmail),
    password: z.string().min(8, MESSAGES.shortPassword).max(128, MESSAGES.longPassword),
});

/** Runs a step that ends by leaving the app; keeps the button busy until then. */
function useLeave() {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string>();

    async function run(step: () => Promise<Outcome | string>) {
        setBusy(true);
        setError(undefined);
        try {
            const result = await step();
            if (typeof result === 'string') return navigation.leave(result);
            if (!result.ok) setError(result.message);
        } catch {
            setError(SOMETHING_WRONG);
        }
        setBusy(false);
    }

    return { busy, error, setError, run };
}

/** Signs in or up, then opens the product and goes back to it. */
async function thenOpen(dest: Destination, outcome: Promise<Outcome>): Promise<Outcome | string> {
    const result = await outcome;
    return result.ok ? openProduct(dest) : result;
}

function errorOf(field: AnyFieldApi): string | undefined {
    const [first] = field.state.meta.errors as ({ message?: string } | string | undefined)[];
    return typeof first === 'string' ? first : first?.message;
}

function TextField({
    field,
    label,
    type,
    autoComplete,
    placeholder,
    hint,
}: {
    field: AnyFieldApi;
    label: string;
    type: 'text' | 'email' | 'password';
    autoComplete: string;
    placeholder?: string;
    hint?: string;
}) {
    const error = errorOf(field);
    const id = field.name;
    const described = [error && `${id}-error`, hint && `${id}-hint`].filter(Boolean).join(' ');
    return (
        <div className="field">
            <label htmlFor={id}>{label}</label>
            <input
                id={id}
                name={id}
                type={type}
                autoComplete={autoComplete}
                placeholder={placeholder}
                value={field.state.value as string}
                onChange={(event) => field.handleChange(event.target.value)}
                onBlur={field.handleBlur}
                aria-invalid={error ? true : undefined}
                aria-describedby={described || undefined}
            />
            {error && (
                <span id={`${id}-error`} className="field-error">
                    {error}
                </span>
            )}
            {hint && (
                <span id={`${id}-hint`} className="hint">
                    {hint}
                </span>
            )}
        </div>
    );
}

function GoogleButton({ dest, label }: { dest: Destination; label: string }) {
    const { busy, error, run } = useLeave();
    return (
        <>
            <Alert message={error} />
            <button
                type="button"
                className="button"
                disabled={busy}
                onClick={() => run(() => startGoogle(dest))}
            >
                <GoogleMark />
                {label}
            </button>
            <div className="divider">or with email</div>
        </>
    );
}

interface SignInPageProps {
    dest: Destination;
    googleFailed: boolean;
    /** Fills in the demo account. The visitor still presses the button: nothing signs in on a GET. */
    demo: boolean;
}

export function SignInPage({ dest, googleFailed, demo }: SignInPageProps) {
    const { busy, error, run } = useLeave();
    const form = useForm({
        defaultValues: demo ? DEMO : { email: '', password: '' },
        validators: { onSubmit: SignInSchema },
        onSubmit: ({ value }) => run(() => thenOpen(dest, signIn(value.email.trim(), value.password))),
    });

    return (
        <Layout title="Sign in to portl">
            <Route dest={dest} />
            <Heading
                title={
                    demo
                        ? `Try ${dest.productName} as Rich Guy`
                        : `Sign in to continue to ${dest.productName}`
                }
                lede={
                    demo
                        ? 'The demo account is filled in for you. Everyone who tries it shares it, and the money is pretend.'
                        : 'One portl account for topr and Blndr.'
                }
            />
            {dest.google && <GoogleButton dest={dest} label="Continue with Google" />}
            <form
                noValidate
                onSubmit={(event) => {
                    event.preventDefault();
                    void form.handleSubmit();
                }}
            >
                <Alert message={error ?? (googleFailed ? MESSAGES.google : undefined)} />
                <form.Field name="email">
                    {(field) => (
                        <TextField
                            field={field}
                            label="Email"
                            type="email"
                            autoComplete="username"
                            placeholder="you@example.com"
                        />
                    )}
                </form.Field>
                <form.Field name="password">
                    {(field) => (
                        <TextField
                            field={field}
                            label="Password"
                            type="password"
                            autoComplete="current-password"
                        />
                    )}
                </form.Field>
                <button type="submit" className="button primary submit" disabled={busy}>
                    Continue to {dest.productName}
                </button>
                <Returning dest={dest} />
            </form>
            <p className="foot">
                New to portl?{' '}
                <Link to="/sign-up" search={{ product: dest.product, return_to: dest.returnTo }}>
                    Create an account
                </Link>
            </p>
        </Layout>
    );
}

export function SignUpPage({ dest }: { dest: Destination }) {
    const { busy, error, run } = useLeave();
    const other = dest.product === 'topr' ? 'Blndr' : 'topr';
    const form = useForm({
        defaultValues: { name: '', email: '', password: '' },
        validators: { onSubmit: SignUpSchema },
        onSubmit: ({ value }) =>
            run(() => thenOpen(dest, signUp(value.name.trim(), value.email.trim(), value.password))),
    });

    return (
        <Layout title="Create your portl account">
            <Route dest={dest} />
            <Heading
                title="Create your portl account"
                lede={`You'll go straight on to ${dest.productName}. It works for ${other} too.`}
            />
            {dest.google && <GoogleButton dest={dest} label="Sign up with Google" />}
            <form
                noValidate
                onSubmit={(event) => {
                    event.preventDefault();
                    void form.handleSubmit();
                }}
            >
                <Alert message={error} />
                <form.Field name="name">
                    {(field) => <TextField field={field} label="Name" type="text" autoComplete="name" />}
                </form.Field>
                <form.Field name="email">
                    {(field) => (
                        <TextField
                            field={field}
                            label="Email"
                            type="email"
                            autoComplete="email"
                            placeholder="you@example.com"
                        />
                    )}
                </form.Field>
                <form.Field name="password">
                    {(field) => (
                        <TextField
                            field={field}
                            label="Password"
                            type="password"
                            autoComplete="new-password"
                            hint="At least 8 characters."
                        />
                    )}
                </form.Field>
                <button type="submit" className="button primary submit" disabled={busy}>
                    Create account and continue to {dest.productName}
                </button>
                <Returning dest={dest} />
            </form>
            <p className="foot">
                Already have a portl account?{' '}
                <Link to="/sign-in" search={{ product: dest.product, return_to: dest.returnTo }}>
                    Sign in
                </Link>
            </p>
        </Layout>
    );
}

export function ContinuePage({ dest, user }: { dest: Destination; user: { name: string; email: string } }) {
    const { busy, error, run } = useLeave();
    const name = dest.productName;
    return (
        <Layout title={`Continue to ${name}`}>
            <Route dest={dest} />
            <Heading
                title={`Continue to ${name}`}
                lede={`You're already signed in to portl. ${name} uses the same account as your other products.`}
            />
            <Who user={user} />
            <Alert message={error} />
            <div className="actions">
                <button
                    type="button"
                    className="button primary"
                    disabled={busy}
                    onClick={() => run(() => openProduct(dest))}
                >
                    Continue as {user.email}
                </button>
                <Link
                    className="button"
                    to="/sign-in"
                    search={{ product: dest.product, return_to: dest.returnTo, switch: '1' }}
                >
                    Use a different account
                </Link>
            </div>
            <Returning dest={dest} className="foot returning" />
        </Layout>
    );
}

export function SignOutPage({ dest, user }: { dest: Destination; user: { name: string; email: string } }) {
    const { busy, error, run } = useLeave();
    return (
        <Layout title="Sign out of portl">
            <Route dest={dest} />
            <Heading
                title="Sign out of portl?"
                lede="You'll be signed out of every product in this browser: topr and Blndr. Other devices stay signed in."
            />
            <Who user={user} />
            <Alert message={error} />
            <div className="actions">
                <button
                    type="button"
                    className="button primary"
                    disabled={busy}
                    onClick={() =>
                        run(async () => {
                            await signOut();
                            return dest.returnTo;
                        })
                    }
                >
                    Sign out everywhere in this browser
                </button>
                <a className="button" href={dest.returnTo}>
                    Stay signed in and go back to {dest.productName}
                </a>
            </div>
            <Returning dest={dest} className="foot returning" />
        </Layout>
    );
}

export function BadLinkPage() {
    const [products, setProducts] = useState<ProductLink[]>([]);
    useEffect(() => {
        loadProducts().then(setProducts, () => {});
    }, []);

    return (
        <Layout title="This link can't be used">
            <span className="problem">
                <svg
                    width="24"
                    height="24"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="#0B1A2A"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                >
                    <path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1" />
                    <path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1" />
                    <path d="M3 3l18 18" />
                </svg>
            </span>
            <Heading
                title="This link can't be used"
                lede="The app that sent you here asked portl to return you to an address it doesn't recognize, so portl won't send you there. Go back to the app and sign in from there."
            />
            <div className="choices">
                {products.map(({ product, name, origin }) => (
                    <a key={product} className="button" href={origin}>
                        <ProductMark product={product} size={20} />
                        Go to {name}
                    </a>
                ))}
            </div>
        </Layout>
    );
}

export function ErrorPage() {
    return (
        <Layout title="Something went wrong">
            <Heading
                title="Something went wrong"
                lede="portl couldn't load this page. Reload it, or go back to the app and try again in a moment."
            />
        </Layout>
    );
}
