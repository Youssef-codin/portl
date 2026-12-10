import { afterEach } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

GlobalRegistrator.register({ url: 'http://localhost:3000/account/sign-in' });

// Testing Library looks for `document` when it is first imported, so only after the DOM exists.
const { cleanup } = await import('@testing-library/react');
afterEach(cleanup);
