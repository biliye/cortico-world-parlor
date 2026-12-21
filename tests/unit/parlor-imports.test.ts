import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import ts from 'typescript';
import { it } from 'vitest';

it('会话入口及其私聊、信箱等本地依赖没有运行时循环导入', () => {
  const done = new Set<string>();
  function visit(file: string, stack: string[]) {
    if (done.has(file)) return;
    if (stack.includes(file)) {
      throw new Error([...stack, file].map(path => relative(process.cwd(), path)).join(' → '));
    }
    // 先去掉类型导入，再跟踪静态 import 和 re-export。
    const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    const js = ts.createSourceFile(file, outputText, ts.ScriptTarget.ES2022);
    for (const stmt of js.statements) {
      if (!ts.isImportDeclaration(stmt) && !ts.isExportDeclaration(stmt)) continue;
      const source = stmt.moduleSpecifier;
      if (source && ts.isStringLiteral(source) && source.text.startsWith('.') && source.text.endsWith('.ts')) {
        visit(resolve(dirname(file), source.text), [...stack, file]);
      }
    }
    done.add(file);
  }
  visit(resolve('web-src/stores/parlor.ts'), []);
});
