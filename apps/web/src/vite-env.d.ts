/// <reference types="vite/client" />

/** Git commit of the build, short form. Set by `vite.config.ts` (`GIT_COMMIT` or the git CLI). */
declare const __APP_GIT_COMMIT__: string;

/** Git branch of the build. Set by `vite.config.ts` (`GIT_BRANCH` or the git CLI). */
declare const __APP_GIT_BRANCH__: string;
