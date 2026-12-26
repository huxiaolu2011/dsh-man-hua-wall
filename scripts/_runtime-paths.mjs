// Shared path resolution for the small standalone Node helpers.
// Works regardless of the caller's cwd and never contains a user name.
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export function resolveDataDir() {
  if (process.env.MANHUA_WALL_DATA_DIR) {
    return path.resolve(process.env.MANHUA_WALL_DATA_DIR);
  }
  const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  return path.join(home, "man-hua-wall");
}
