declare const __APP_VERSION__: string | undefined;

/** Package version injected at build/test time via `__APP_VERSION__`, with fallback. */
export const APP_VERSION: string = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.10.0';
