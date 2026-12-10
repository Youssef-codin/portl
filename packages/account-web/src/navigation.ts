/** Leaving the app, always for a URL identity sent back. An object, so tests can watch it. */
export const navigation = {
    leave(url: string): void {
        window.location.assign(url);
    },
    /** For a redirect the user didn't ask for, so Back doesn't land on it again. */
    replace(url: string): void {
        window.location.replace(url);
    },
};
