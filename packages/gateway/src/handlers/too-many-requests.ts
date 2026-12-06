import type { Context } from 'hono';
import type { Env } from '../context.ts';

export const tooManyRequests = (c: Context<Env>, retryAfter: number) =>
    c.json({ message: 'Too Many Requests' }, 429, { 'Retry-After': String(retryAfter) });
