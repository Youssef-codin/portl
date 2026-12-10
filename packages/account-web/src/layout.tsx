import type { ReactNode } from 'react';
import type { Destination, Product } from './api.ts';

export function PortlMark({ size }: { size: number }) {
    return (
        <svg width={size} height={size} viewBox="0 0 100 100" aria-hidden="true">
            <path d="M10 96V50a40 40 0 0 1 80 0v46z" fill="#C8D0D9" />
            <path d="M23 96V53a27 27 0 0 1 54 0v43z" fill="#93A4B6" />
            <path d="M35 96V56a15 15 0 0 1 30 0v40z" fill="#4A6884" />
            <path d="M44 96V60a6 6 0 0 1 12 0v36z" fill="#0B1A2A" />
        </svg>
    );
}

export function ProductMark({ product, size }: { product: Product; size: number }) {
    if (product === 'topr') {
        return (
            <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
                <rect width="64" height="64" rx="18" fill="#0c0d0f" />
                <path d="M23 14v27q0 7 7 7h4M14 25h22" fill="none" stroke="#fff" strokeWidth="9" />
                <circle cx="47" cy="46" r="6.5" fill="#ff8ad1" />
            </svg>
        );
    }
    return (
        <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
            <rect width="64" height="64" rx="15" fill="#5B6068" />
            <text
                x="32"
                y="44"
                textAnchor="middle"
                fontFamily="Geist, sans-serif"
                fontWeight="700"
                fontSize="34"
                fill="#FFFFFF"
            >
                B
            </text>
        </svg>
    );
}

export function GoogleMark() {
    return (
        <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
            <path
                fill="#EA4335"
                d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
            />
            <path
                fill="#4285F4"
                d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
            />
            <path
                fill="#FBBC05"
                d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
            />
            <path
                fill="#34A853"
                d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
            />
        </svg>
    );
}

export function Layout({ title, children }: { title: string; children: ReactNode }) {
    return (
        <div className="page">
            <title>{title}</title>
            <header className="top">
                <PortlMark size={26} />
                <span className="wordmark">portl</span>
            </header>
            <main>
                <div className="arch">
                    <div className="card">{children}</div>
                </div>
            </main>
        </div>
    );
}

export function Route({ dest }: { dest: Destination }) {
    const name = dest.productName;
    return (
        <div className="route" role="img" aria-label={`From ${name}, through portl, back to ${name}`}>
            <ProductMark product={dest.product} size={28} />
            <span className="dash" />
            <PortlMark size={36} />
            <span className="dash" />
            <ProductMark product={dest.product} size={28} />
        </div>
    );
}

export function Heading({ title, lede }: { title: string; lede: string }) {
    return (
        <div className="heading">
            <h1>{title}</h1>
            <p className="lede">{lede}</p>
        </div>
    );
}

export function Alert({ message }: { message?: string }) {
    if (!message) return null;
    return (
        <p className="alert" role="alert" id="form-error">
            <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
            >
                <circle cx="12" cy="12" r="9" />
                <path d="M12 7.5v5" />
                <path d="M12 16.5v.01" />
            </svg>
            {message}
        </p>
    );
}

export function Returning({ dest, className = 'returning' }: { dest: Destination; className?: string }) {
    return (
        <p className={className}>
            Returning to <span>{new URL(dest.returnTo).host}</span>
        </p>
    );
}

export function Who({ user }: { user: { name: string; email: string } }) {
    return (
        <div className="who">
            <span className="avatar" aria-hidden="true">
                {(user.name || user.email).charAt(0).toUpperCase()}
            </span>
            <div className="who-text">
                <span className="who-name">{user.name}</span>
                <span className="who-email">{user.email}</span>
            </div>
        </div>
    );
}
