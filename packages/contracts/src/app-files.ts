import path from "node:path";
import { fileURLToPath } from "node:url";

// Where ADEPT finds the files that belong to it: its helpers, scripts and pages. The place follows from the running module
// and never from the current folder. That can be the folder of a project from someone else, and a program with the right
// name there would get the keys of the user, or run instead of the sandbox.
//
// This module runs in two places only: here, from the sources, or inside a bundle that `scripts/build.mjs` wrote to `dist/`.
// The packaged app keeps the folders of the repository (`resources/app/dist`, `resources/app/packages/...`).

/** Whether ADEPT runs from the TypeScript sources and not from a bundle. */
export const runsFromSources = () => import.meta.url.endsWith(".ts");

const here = () => path.dirname(fileURLToPath(import.meta.url));

/** A file of ADEPT, by its path from the root of the repository or of the packaged app. It need not exist. */
export const appFile = (relPath: string) => path.join(here(), runsFromSources() ? "../../.." : "..", relPath);

/** A file that `pnpm build` makes: beside the running bundle, or in the `dist` of the repository. It need not exist. */
export const builtFile = (name: string) => (runsFromSources() ? appFile("dist/" + name) : path.join(here(), name));
