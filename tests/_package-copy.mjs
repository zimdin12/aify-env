// The files a daemon and a doctor run from, copied, for a test that has to change them. A change in the checkout itself
// reaches every test that reads or copies it at that moment.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

/** Copies them into `scratch` and returns the copy's folder. */
export function packageCopy(scratch) {
  const pkg = path.join(scratch, "package");
  fs.mkdirSync(pkg);
  for (const name of ["bin", "lib", "package.json", "VERSION", "README.md"]) {
    fs.cpSync(path.join(ROOT, name), path.join(pkg, name), { recursive: true });
  }
  return pkg;
}
