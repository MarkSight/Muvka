/** vitest-temp-root.mjs 的类型声明（各包 vitest 配置以 TypeScript 导入）。 */
export declare function resolveVitestTempRoot(env?: NodeJS.ProcessEnv): string;
export declare function vitestTempEnv(env?: NodeJS.ProcessEnv): {
  TEMP: string;
  TMP: string;
  TMPDIR: string;
};
