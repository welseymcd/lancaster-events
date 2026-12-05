// Compile src/**/*.ts to dist/**/*.js by stripping types only (no bundling). Production runs dist/
// because some Node builds (distribution nodejs packages, for one) ship without TypeScript type stripping.
// dist/ sits beside src/, so relative paths such as "../public/" resolve the same from both.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = new URL("../", import.meta.url);
const src = new URL("src/", root);
const out = new URL("dist/", root);
rmSync(out, { recursive: true, force: true });
mkdirSync(out);
for (const name of readdirSync(src, { recursive: true }).filter((f) => f.endsWith(".ts")).sort()) {
  const { outputText, diagnostics } = ts.transpileModule(readFileSync(new URL(name, src), "utf8"), {
    fileName: name,
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.ESNext, // package.json is "type": "module"
      verbatimModuleSyntax: true,
      rewriteRelativeImportExtensions: true,
    },
  });
  if (diagnostics?.length) throw new Error(`${name}: ${ts.flattenDiagnosticMessageText(diagnostics[0].messageText, "\n")}`);
  const target = new URL(name.replace(/\.ts$/, ".js"), out);
  mkdirSync(dirname(fileURLToPath(target)), { recursive: true });
  writeFileSync(target, outputText);
}
console.log("built dist/");
