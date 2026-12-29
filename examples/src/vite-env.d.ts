/// <reference types="vite/client" />

interface ImportMetaEnv {
    /** The babylon.quarks version, set in `vite.config.ts` from the package's `package.json`. */
    readonly VITE_QUARKS_VERSION: string;
    /** The version of the effect format it writes, set there from the schema's `$id`. */
    readonly VITE_QUARKS_FORMAT: string;
}
