import path from 'node:path';
import { createRun, buildManifest, buildRunContext, writeStandardRunFiles, collectSourceFiles, sourceScopeForFile, readText, repoRoot, categoryRequirementReport, getArg } from './lib/common.mjs';

const phase = getArg('phase', 'baseline');
const suite = 'static';
const { runId, runDir, git } = await createRun(phase, suite);

const sourceFiles = await collectSourceFiles();
const typeSafety = await measureTypeSafety(sourceFiles);

const manifest = await buildManifest({
  phase,
  suite,
  runId,
  git,
});
const runContext = await buildRunContext({
  extra: {
    source_roots: ['web/src', 'api/src', 'shared/src'],
    source_scopes: {
      runtime_source: 'Application source under web/src, api/src, and shared/src excluding tests and test helpers.',
      test_source: '*.test.ts(x), *.spec.ts(x), and __tests__ folders.',
      test_support_source: 'api/src/test, web/src/test, and shared/src/test helpers.',
    },
    typescript_projects: ['tsconfig.json', 'web/tsconfig.json', 'api/tsconfig.json', 'shared/tsconfig.json'],
    excluded_paths: ['node_modules', 'dist', 'build', 'coverage', '.turbo', '.next', 'audit/artifacts'],
  },
});

const metrics = {
  type_safety: typeSafety,
};

const requirementReport = {
  suite,
  status: typeSafety.status,
  categories: [
    categoryRequirementReport('type_safety', typeSafety.status, typeSafety.deliverable_values, typeSafety.missing_fields),
  ],
};

const methodology = `# Static Audit Methodology

Command: \`node audit/scripts/run-static-audit.mjs --phase ${phase}\`

Scope:

- Runtime source: \`web/src\`, \`api/src\`, and \`shared/src\`, excluding tests and test helpers.
- Test source: \`*.test.ts(x)\`, \`*.spec.ts(x)\`, and \`__tests__\` folders.
- Test support source: \`api/src/test\`, \`web/src/test\`, and \`shared/src/test\`.

Generated files, build output, coverage output, dependencies, and prior audit artifacts are excluded.

The type-safety suite loads each TypeScript project with the compiler API so inherited \`tsconfig\` settings and compiler defaults are resolved the same way \`tsc\` resolves them. It walks TypeScript AST nodes for explicit \`any\`, type assertions, non-null assertions, TypeScript suppression comments, and untyped parameters; collects compiler diagnostics with \`noImplicitAny\` enabled for implicit \`any\` findings; and asks the TypeScript checker for source-origin resolved \`any\` values from omitted generic defaults, external library APIs, and unannotated declarations. It reports aggregate totals plus runtime, test, and test-support subtotals so production risk can be separated from test debt.

Route, runtime, accessibility, security, and test evidence are owned by their dedicated audit suites.
`;

await writeStandardRunFiles({ runDir, manifest, runContext, metrics, requirementReport, methodology });
console.log(`Static audit complete. Artifacts: ${path.relative(process.cwd(), runDir)}`);

async function measureTypeSafety(files) {
  let ts;
  const missing = [];
  try {
    ts = await import('typescript');
  } catch (error) {
    missing.push(`TypeScript compiler API unavailable for type-safety scan: ${String(error.message || error)}`);
  }

  if (!ts) {
    return {
      status: 'incomplete',
      missing_fields: missing,
      deliverable_values: {},
      totals: emptyTypeSafetyTotals(),
      strictness: null,
      per_file: [],
    };
  }

  const fileStats = new Map(files.map((filePath) => [fileKey(filePath), emptyFileTypeSafetyStats(filePath)]));
  const projects = loadTypeScriptProjects(ts, files, missing);
  const sourceFilesByPath = collectProgramSourceFiles(ts, projects, fileStats);

  for (const filePath of files) {
    const key = fileKey(filePath);
    const stats = fileStats.get(key);
    const raw = await readText(filePath);
    const sourceFile = sourceFilesByPath.get(key) || ts.createSourceFile(
      filePath,
      raw,
      ts.ScriptTarget.Latest,
      true,
      filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    );
    scanTypeSafetySyntax(ts, sourceFile, raw, stats);
  }

  addImplicitAnyDiagnostics(ts, projects, fileStats);
  addResolvedAnySources(ts, projects, fileStats);

  const perFile = Array.from(fileStats.values())
    .map((item) => ({ ...item, total: typeSafetyTotal(item) }))
    .filter((item) => item.total > 0);
  const totals = perFile.reduce((acc, item) => {
    acc.explicit_any += item.explicit_any;
    acc.implicit_any += item.implicit_any;
    acc.inferred_any += item.inferred_any;
    acc.defaulted_generic_any += item.defaulted_generic_any;
    acc.external_library_any += item.external_library_any;
    acc.untyped_declaration_any += item.untyped_declaration_any;
    acc.type_assertions += item.type_assertions;
    acc.type_assertions_using_as += item.type_assertions_using_as;
    acc.type_assertions_angle_bracket += item.type_assertions_angle_bracket;
    acc.non_null_assertions += item.non_null_assertions;
    acc.ts_suppressions += item.ts_suppressions;
    acc.untyped_parameters += item.untyped_parameters;
    acc.total += item.total;
    acc.by_package[item.package] ??= 0;
    acc.by_package[item.package] += item.total;
    acc.by_scope[item.source_scope] ??= emptyTypeSafetyTotals();
    addTypeSafetyTotals(acc.by_scope[item.source_scope], item);
    return acc;
  }, {
    explicit_any: 0,
    implicit_any: 0,
    inferred_any: 0,
    defaulted_generic_any: 0,
    external_library_any: 0,
    untyped_declaration_any: 0,
    type_assertions: 0,
    type_assertions_using_as: 0,
    type_assertions_angle_bracket: 0,
    non_null_assertions: 0,
    ts_suppressions: 0,
    untyped_parameters: 0,
    total: 0,
    by_package: {},
    by_scope: {},
  });

  const strictness = measureStrictness(projects);
  const sortedPerFile = perFile.sort((a, b) => b.total - a.total);
  const totalAnySources = totals.explicit_any + totals.implicit_any + totals.inferred_any;
  const deliverableValues = {
    total_any_types: totalAnySources,
    total_any_sources: totalAnySources,
    total_explicit_any_types: totals.explicit_any,
    total_implicit_any_types: totals.implicit_any,
    total_inferred_any_sources: totals.inferred_any,
    total_defaulted_generic_any_sources: totals.defaulted_generic_any,
    total_external_library_any_sources: totals.external_library_any,
    total_untyped_declaration_any_sources: totals.untyped_declaration_any,
    total_type_assertions: totals.type_assertions,
    total_type_assertions_using_as: totals.type_assertions_using_as,
    total_type_assertions_angle_bracket: totals.type_assertions_angle_bracket,
    total_non_null_assertions: totals.non_null_assertions,
    total_ts_ignore_and_ts_expect_error: totals.ts_suppressions,
    strict_mode_enabled: strictness.all_strict,
    strict_mode_error_count_when_disabled: strictness.all_strict ? 0 : strictness.strict_mode_error_count_when_disabled,
    top_5_violation_dense_files: topViolationDenseFiles(sortedPerFile),
    top_5_runtime_violation_dense_files: topViolationDenseFiles(sortedPerFile.filter((item) => item.source_scope === 'runtime_source')),
    top_5_test_violation_dense_files: topViolationDenseFiles(sortedPerFile.filter((item) => item.source_scope === 'test_source')),
    top_5_test_support_violation_dense_files: topViolationDenseFiles(sortedPerFile.filter((item) => item.source_scope === 'test_support_source')),
    violations_by_source_scope: normalizeScopeTotals(totals.by_scope),
  };

  return {
    status: missing.length === 0 ? 'complete' : 'incomplete',
    missing_fields: missing,
    deliverable_values: deliverableValues,
    totals,
    strictness,
    per_file: sortedPerFile,
  };
}

function emptyTypeSafetyTotals() {
  return {
    explicit_any: 0,
    implicit_any: 0,
    inferred_any: 0,
    defaulted_generic_any: 0,
    external_library_any: 0,
    untyped_declaration_any: 0,
    type_assertions: 0,
    type_assertions_using_as: 0,
    type_assertions_angle_bracket: 0,
    non_null_assertions: 0,
    ts_suppressions: 0,
    untyped_parameters: 0,
    total: 0,
  };
}

function addTypeSafetyTotals(target, item) {
  target.explicit_any += item.explicit_any;
  target.implicit_any += item.implicit_any;
  target.inferred_any += item.inferred_any;
  target.defaulted_generic_any += item.defaulted_generic_any;
  target.external_library_any += item.external_library_any;
  target.untyped_declaration_any += item.untyped_declaration_any;
  target.type_assertions += item.type_assertions;
  target.type_assertions_using_as += item.type_assertions_using_as;
  target.type_assertions_angle_bracket += item.type_assertions_angle_bracket;
  target.non_null_assertions += item.non_null_assertions;
  target.ts_suppressions += item.ts_suppressions;
  target.untyped_parameters += item.untyped_parameters;
  target.total += item.total;
}

function normalizeScopeTotals(byScope) {
  return Object.fromEntries(
    ['runtime_source', 'test_source', 'test_support_source'].map((scope) => [
      scope,
      byScope[scope] || emptyTypeSafetyTotals(),
    ])
  );
}

function topViolationDenseFiles(files) {
  return files.slice(0, 5).map((item) => {
    const { resolved_any_sources, implicit_any_diagnostics, ...summary } = item;
    return summary;
  });
}

function emptyFileTypeSafetyStats(filePath) {
  return {
    file: path.relative(repoRoot, filePath).replaceAll(path.sep, '/'),
    package: packageFor(filePath),
    source_scope: sourceScopeForFile(filePath),
    explicit_any: 0,
    implicit_any: 0,
    implicit_any_diagnostics: [],
    inferred_any: 0,
    defaulted_generic_any: 0,
    external_library_any: 0,
    untyped_declaration_any: 0,
    resolved_any_sources: [],
    type_assertions: 0,
    type_assertions_using_as: 0,
    type_assertions_angle_bracket: 0,
    non_null_assertions: 0,
    ts_suppressions: 0,
    untyped_parameters: 0,
    total: 0,
  };
}

function fileKey(filePath) {
  return path.resolve(filePath).replaceAll(path.sep, '/').toLowerCase();
}

function typeSafetyTotal(item) {
  return item.explicit_any +
    item.implicit_any +
    item.inferred_any +
    item.type_assertions +
    item.non_null_assertions +
    item.ts_suppressions +
    item.untyped_parameters;
}

function loadTypeScriptProjects(ts, files, missing) {
  const configs = ['tsconfig.json', 'web/tsconfig.json', 'api/tsconfig.json', 'shared/tsconfig.json'];
  const projects = [];
  for (const configPath of configs) {
    const absolute = path.join(repoRoot, configPath);
    if (!ts.sys.fileExists(absolute)) {
      projects.push({ config: configPath, exists: false });
      continue;
    }

    const configFile = ts.readConfigFile(absolute, ts.sys.readFile);
    if (configFile.error) {
      missing.push(formatDiagnostic(ts, configFile.error));
      projects.push({ config: configPath, exists: true, parse_errors: [formatDiagnostic(ts, configFile.error)] });
      continue;
    }

    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, path.dirname(absolute), {}, absolute);
    const parseErrors = parsed.errors.map((diagnostic) => formatDiagnostic(ts, diagnostic));
    missing.push(...parseErrors);

    const auditOptions = {
      ...parsed.options,
      noEmit: true,
      noImplicitAny: true,
      noImplicitThis: true,
    };
    const ownedFiles = files.filter((filePath) => projectOwnsSourceFile(configPath, filePath));
    const program = ownedFiles.length > 0
      ? ts.createProgram({
          rootNames: ownedFiles,
          options: auditOptions,
          projectReferences: parsed.projectReferences,
        })
      : null;
    projects.push({
      config: configPath,
      exists: true,
      compiler_options: parsed.options,
      effective_strict_options: effectiveStrictOptions(parsed.options),
      additional_type_safety_options: additionalTypeSafetyOptions(parsed.options),
      audit_options: auditOptions,
      file_count: ownedFiles.length,
      parse_errors: parseErrors,
      program,
    });
  }
  return projects;
}

function collectProgramSourceFiles(ts, projects, fileStats) {
  const sourceFiles = new Map();
  for (const project of projects) {
    if (!project.program) continue;
    for (const sourceFile of project.program.getSourceFiles()) {
      if (sourceFile.isDeclarationFile) continue;
      const key = fileKey(sourceFile.fileName);
      if (!fileStats.has(key) || sourceFiles.has(key)) continue;
      if (!projectOwnsSourceFile(project.config, sourceFile.fileName)) continue;
      sourceFiles.set(key, sourceFile);
    }
  }
  return sourceFiles;
}

function scanTypeSafetySyntax(ts, source, raw, stats) {
  stats.ts_suppressions = countTsSuppressions(raw);
  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      stats.explicit_any += 1;
    }
    if (ts.isAsExpression(node) && !isConstAssertion(node, source)) {
      stats.type_assertions += 1;
      stats.type_assertions_using_as += 1;
    }
    if (ts.isTypeAssertionExpression(node)) {
      stats.type_assertions += 1;
      stats.type_assertions_angle_bracket += 1;
    }
    if (ts.isNonNullExpression(node)) {
      stats.non_null_assertions += 1;
    }
    if (isFunctionLikeWithParameters(ts, node)) {
      for (const param of node.parameters || []) {
        if (isUntypedParameter(ts, param)) {
          stats.untyped_parameters += 1;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

function isConstAssertion(node, source) {
  return node.type?.getText(source) === 'const';
}

function isFunctionLikeWithParameters(ts, node) {
  return ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node);
}

function isUntypedParameter(ts, param) {
  return !param.type &&
    !param.initializer &&
    !param.dotDotDotToken &&
    param.name?.kind !== ts.SyntaxKind.ThisKeyword;
}

function countTsSuppressions(raw) {
  const suppression = /@ts-(?:ignore|expect-error)\b/g;
  let count = 0;
  let i = 0;
  let state = 'code';
  let quote = '';

  while (i < raw.length) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (state === 'code') {
      if (ch === '/' && next === '/') {
        const end = raw.indexOf('\n', i + 2);
        const comment = raw.slice(i, end === -1 ? raw.length : end);
        count += Array.from(comment.matchAll(suppression)).length;
        i = end === -1 ? raw.length : end;
        continue;
      }
      if (ch === '/' && next === '*') {
        const end = raw.indexOf('*/', i + 2);
        const comment = raw.slice(i, end === -1 ? raw.length : end + 2);
        count += Array.from(comment.matchAll(suppression)).length;
        i = end === -1 ? raw.length : end + 2;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        state = 'string';
      }
      i += 1;
      continue;
    }

    if (state === 'string') {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) {
        state = 'code';
      }
      i += 1;
    }
  }
  return count;
}

function addResolvedAnySources(ts, projects, fileStats) {
  const seen = new Set();

  for (const project of projects) {
    if (!project.program) continue;
    const checker = project.program.getTypeChecker();

    for (const sourceFile of project.program.getSourceFiles()) {
      if (sourceFile.isDeclarationFile) continue;
      if (!projectOwnsSourceFile(project.config, sourceFile.fileName)) continue;
      const stats = fileStats.get(fileKey(sourceFile.fileName));
      if (!stats) continue;

      const visit = (node) => {
        const source = classifyResolvedAnySource(ts, checker, node, sourceFile);
        if (source) {
          const key = `${fileKey(sourceFile.fileName)}:${source.kind}:${node.getStart(sourceFile)}:${node.getEnd()}`;
          if (!seen.has(key)) {
            seen.add(key);
            recordResolvedAnySource(ts, checker, stats, sourceFile, node, project.config, source);
          }
        }

        ts.forEachChild(node, visit);
      };

      visit(sourceFile);
    }
  }
}

function classifyResolvedAnySource(ts, checker, node, sourceFile) {
  if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
    return classifyInvocationAnySource(ts, checker, node, sourceFile);
  }

  if (ts.isTypeReferenceNode(node) || ts.isExpressionWithTypeArguments(node)) {
    return classifyTypeReferenceAnySource(ts, checker, node, sourceFile);
  }

  if (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) {
    return classifyUntypedDeclarationAnySource(ts, checker, node, sourceFile);
  }

  return null;
}

function classifyInvocationAnySource(ts, checker, node, sourceFile) {
  if (containsAnyKeyword(ts, node)) return null;

  const type = checker.getTypeAtLocation(node);
  if (!containsAnyType(ts, checker, type)) return null;

  const signature = checker.getResolvedSignature(node);
  if (signatureUsesDefaultAny(ts, checker, signature, node)) {
    return {
      kind: 'defaulted_generic_any',
      reason: 'Invocation omitted a generic type argument whose default resolves to any.',
      resolvedType: type,
    };
  }

  if (signatureReturnsExternalAny(ts, signature)) {
    return {
      kind: 'external_library_any',
      reason: 'Invocation returns any from an external declaration.',
      resolvedType: type,
    };
  }

  if (!signature && isDirectAnyType(ts, type)) {
    return {
      kind: 'external_library_any',
      reason: 'Invocation resolves directly to any with no inspectable signature.',
      resolvedType: type,
    };
  }

  return null;
}

function classifyTypeReferenceAnySource(ts, checker, node, sourceFile) {
  if (containsAnyKeyword(ts, node)) return null;

  const type = checker.getTypeAtLocation(node);
  if (!containsAnyType(ts, checker, type)) return null;

  const typeName = ts.isTypeReferenceNode(node) ? node.typeName : node.expression;
  const symbol = checker.getSymbolAtLocation(typeName);
  const declarations = declarationsForSymbol(ts, checker, symbol);

  if (typeReferenceUsesDefaultAny(ts, checker, declarations, node.typeArguments?.length || 0)) {
    return {
      kind: 'defaulted_generic_any',
      reason: 'Type reference omitted a generic type argument whose default resolves to any.',
      resolvedType: type,
    };
  }

  if (declarations.some((declaration) => isExternalDeclaration(declaration)) && isDirectAnyType(ts, type)) {
    return {
      kind: 'external_library_any',
      reason: 'Type reference resolves directly to any from an external declaration.',
      resolvedType: type,
    };
  }

  return null;
}

function classifyUntypedDeclarationAnySource(ts, checker, node, sourceFile) {
  if (node.type || containsAnyKeyword(ts, node)) return null;
  if (node.initializer && !isDeclarationInitializerAnyOrigin(ts, node.initializer)) return null;

  const type = checker.getTypeAtLocation(node.name);
  if (!containsAnyType(ts, checker, type)) return null;

  return {
    kind: 'untyped_declaration_any',
    reason: node.initializer
      ? 'Unannotated declaration initializer resolves to any without a call/type-reference source.'
      : 'Unannotated declaration with no initializer resolves to any.',
    resolvedType: type,
  };
}

function recordResolvedAnySource(ts, checker, stats, sourceFile, node, projectConfig, source) {
  stats.inferred_any += 1;
  stats[source.kind] += 1;

  const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  stats.resolved_any_sources.push({
    kind: source.kind,
    line: position.line + 1,
    character: position.character + 1,
    project: projectConfig,
    reason: source.reason,
    resolved_type: truncateForArtifact(typeToStringSafe(checker, source.resolvedType, node), 180),
    expression: truncateForArtifact(node.getText(sourceFile).replace(/\s+/g, ' '), 180),
  });
}

function signatureUsesDefaultAny(ts, checker, signature, node) {
  if (!signature) return false;

  const declarations = [
    signature.declaration,
    signature.target?.declaration,
  ].filter(Boolean);
  const suppliedTypeArgumentCount = node.typeArguments?.length || 0;

  return declarations.some((declaration) =>
    typeReferenceUsesDefaultAny(ts, checker, [declaration], suppliedTypeArgumentCount)
  );
}

function typeReferenceUsesDefaultAny(ts, checker, declarations, suppliedTypeArgumentCount) {
  for (const declaration of declarations) {
    const typeParameters = declaration?.typeParameters || [];
    for (let index = suppliedTypeArgumentCount; index < typeParameters.length; index += 1) {
      const defaultType = typeParameters[index]?.default;
      if (!defaultType) continue;
      if (containsAnyKeyword(ts, defaultType)) return true;

      const resolvedDefault = checker.getTypeAtLocation(defaultType);
      if (containsAnyType(ts, checker, resolvedDefault)) return true;
    }
  }

  return false;
}

function signatureReturnsExternalAny(ts, signature) {
  const declarations = [
    signature?.declaration,
    signature?.target?.declaration,
  ].filter(Boolean);

  return declarations.some((declaration) =>
    isExternalDeclaration(declaration) &&
    declaration.type &&
    containsAnyKeyword(ts, declaration.type)
  );
}

function declarationsForSymbol(ts, checker, symbol) {
  if (!symbol) return [];
  const declarations = [...(symbol.declarations || [])];
  if ((symbol.flags & ts.SymbolFlags.Alias) !== 0) {
    try {
      declarations.push(...(checker.getAliasedSymbol(symbol).declarations || []));
    } catch {
      // Some synthetic symbols cannot be resolved as aliases.
    }
  }
  return declarations;
}

function containsAnyKeyword(ts, node) {
  let found = false;
  const visit = (current) => {
    if (found) return;
    if (current.kind === ts.SyntaxKind.AnyKeyword) {
      found = true;
      return;
    }
    ts.forEachChild(current, visit);
  };
  visit(node);
  return found;
}

function containsAnyType(ts, checker, type, seen = new Set()) {
  if (!type) return false;
  if (isDirectAnyType(ts, type)) return true;
  if (seen.has(type.id)) return false;
  seen.add(type.id);

  if (type.isUnionOrIntersection?.()) {
    return type.types.some((item) => containsAnyType(ts, checker, item, seen));
  }

  for (const typeArgument of typeArgumentsForType(ts, checker, type)) {
    if (containsAnyType(ts, checker, typeArgument, seen)) return true;
  }

  return false;
}

function isDirectAnyType(ts, type) {
  return Boolean(type && (type.flags & ts.TypeFlags.Any));
}

function typeArgumentsForType(ts, checker, type) {
  const output = [];
  if (type.aliasTypeArguments) output.push(...type.aliasTypeArguments);
  if (type.resolvedTypeArguments) output.push(...type.resolvedTypeArguments);
  if (type.typeArguments) output.push(...type.typeArguments);

  if (type.objectFlags && (type.objectFlags & ts.ObjectFlags.Reference)) {
    try {
      output.push(...checker.getTypeArguments(type));
    } catch {
      // Some object types look reference-like but do not expose type arguments.
    }
  }

  return Array.from(new Set(output));
}

function isDeclarationInitializerAnyOrigin(ts, initializer) {
  return (ts.isArrayLiteralExpression(initializer) && initializer.elements.length === 0) ||
    (ts.isObjectLiteralExpression(initializer) && initializer.properties.length === 0);
}

function isExternalDeclaration(declaration) {
  const sourceFile = declaration?.getSourceFile?.();
  return Boolean(sourceFile?.isDeclarationFile);
}

function typeToStringSafe(checker, type, node) {
  try {
    return checker.typeToString(type, node);
  } catch {
    return '<unprintable>';
  }
}

function truncateForArtifact(value, maxLength) {
  const text = String(value);
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}...` : text;
}

function addImplicitAnyDiagnostics(ts, projects, fileStats) {
  const seen = new Set();
  for (const project of projects) {
    if (!project.program) continue;
    for (const diagnostic of ts.getPreEmitDiagnostics(project.program)) {
      if (!diagnostic.file || !isImplicitAnyDiagnostic(ts, diagnostic)) continue;
      if (!projectOwnsSourceFile(project.config, diagnostic.file.fileName)) continue;
      const key = fileKey(diagnostic.file.fileName);
      const stats = fileStats.get(key);
      if (!stats) continue;
      const message = formatDiagnostic(ts, diagnostic);
      const diagnosticKey = `${key}:${diagnostic.code}:${diagnostic.start ?? -1}:${message}`;
      if (seen.has(diagnosticKey)) continue;
      seen.add(diagnosticKey);

      stats.implicit_any += 1;
      const position = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
      stats.implicit_any_diagnostics.push({
        code: diagnostic.code,
        line: position.line + 1,
        character: position.character + 1,
        message,
        project: project.config,
      });
    }
  }
}

function projectOwnsSourceFile(configPath, filePath) {
  const rel = path.relative(repoRoot, filePath).replaceAll(path.sep, '/');
  if (rel.startsWith('api/src/')) return configPath === 'api/tsconfig.json';
  if (rel.startsWith('web/src/')) return configPath === 'web/tsconfig.json';
  if (rel.startsWith('shared/src/')) return configPath === 'shared/tsconfig.json';
  return configPath === 'tsconfig.json';
}

function isImplicitAnyDiagnostic(ts, diagnostic) {
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ');
  return /\bimplicitly\b.*\bany\b/i.test(message) || /\bany\b.*\bimplicitly\b/i.test(message);
}

function formatDiagnostic(ts, diagnostic) {
  return `TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}`;
}

function measureStrictness(projects) {
  const configs = projects.map((project) => ({
    config: project.config,
    exists: project.exists,
    file_count: project.file_count ?? 0,
    parse_errors: project.parse_errors || [],
    strict_options: project.effective_strict_options || null,
    additional_type_safety_options: project.additional_type_safety_options || null,
  }));
  const existing = configs.filter((item) => item.exists);
  const allStrict = existing.length > 0 &&
    existing.every((item) => item.strict_options && Object.values(item.strict_options).every((value) => value === true));
  const disabledStrictFlags = existing.flatMap((item) =>
    Object.entries(item.strict_options || {})
      .filter(([, value]) => value !== true)
      .map(([flag]) => `${item.config}:${flag}`)
  );
  return {
    configs,
    all_strict: allStrict,
    disabled_strict_flags: disabledStrictFlags,
    strict_mode_error_count_when_disabled: disabledStrictFlags.length,
    note: allStrict ? 'All audited TypeScript projects resolve strict-family options to true.' : 'One or more audited TypeScript projects resolves a strict-family option to false.',
  };
}

function effectiveStrictOptions(options) {
  const strictDefault = options.strict === true;
  return {
    strict: options.strict === true,
    noImplicitAny: options.noImplicitAny ?? strictDefault,
    noImplicitThis: options.noImplicitThis ?? strictDefault,
    strictNullChecks: options.strictNullChecks ?? strictDefault,
    strictFunctionTypes: options.strictFunctionTypes ?? strictDefault,
    strictBindCallApply: options.strictBindCallApply ?? strictDefault,
    strictPropertyInitialization: options.strictPropertyInitialization ?? strictDefault,
    strictBuiltinIteratorReturn: options.strictBuiltinIteratorReturn ?? strictDefault,
    alwaysStrict: options.alwaysStrict ?? strictDefault,
    useUnknownInCatchVariables: options.useUnknownInCatchVariables ?? strictDefault,
  };
}

function additionalTypeSafetyOptions(options) {
  return {
    noUncheckedIndexedAccess: options.noUncheckedIndexedAccess === true,
  };
}

function packageFor(filePath) {
  const rel = path.relative(repoRoot, filePath).replaceAll(path.sep, '/');
  return rel.split('/')[0] || 'unknown';
}
