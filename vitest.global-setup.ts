import { rmSync } from "node:fs";

/** Remove the temporary home directory made in vitest.config.ts once the run is over. */
export default function setup() {
    return () => rmSync(process.env["PANTHEON_TEST_HOME"]!, { recursive: true, force: true });
}
