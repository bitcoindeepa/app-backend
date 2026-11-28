/**
 * `import()` for ESM-only packages (jose, better-auth) from this CommonJS
 * build. tsc rewrites `await import(x)` into `require(x)`, which throws
 * ERR_REQUIRE_ESM on Node 18 (no require(esm)); routing the import through
 * `new Function` hides it from tsc, so Node runs a real dynamic import().
 * Not eval of user input.
 *
 * The random comment gives each module instance its own source text: V8
 * caches compiled functions by source, and under Jest a cached copy keeps
 * importing through the module environment of the first test file that
 * compiled it, so a later test file in the same worker fails with "Test
 * environment has been torn down".
 */
// eslint-disable-next-line @typescript-eslint/no-implied-eval
export const importEsm = new Function(
  'specifier',
  `return import(specifier) // ${Math.random()}`,
) as <T>(specifier: string) => Promise<T>;
