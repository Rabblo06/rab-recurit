#!/usr/bin/env node
'use strict';
// node tools/api-breaking-changes/extract-openapi.cjs --root <tree> --out <file> [--modules-root <dir>]
//
// API breaking-changes check (owner 2027-01-01 22:00, "to protect the Android and iPhone apps"). Writes an OpenAPI 3.0.3
// description of rab-server's REST API, read STATICALLY from the TypeScript source of one tree with the TypeScript
// compiler and its type checker. Nothing is built, booted or served, and nothing is committed: ci-breaking-changes.yaml
// runs this twice, on the pull request's base tree and on its head, and compare-openapi.cjs diffs the two documents.
//
//   --root          the tree to read: <root>/packages/rab-server/src and <root>/packages/rab-shared/src.
//   --modules-root  where node_modules lives (default: --root). The base tree is extracted with `git archive`, without its
//                   own node_modules; package imports that do not resolve from the tree are resolved from here instead.
//   --out           the JSON document.
//
// What it reads, per @Controller class and per @Get/@Post/@Put/@Patch/@Delete/@Sse handler:
//   - method and full path (controller prefix + handler path, `:id` -> `{id}`);
//   - path, query and body parameters. A @Body()/@Query() DTO class is expanded field by field; a field is REQUIRED unless it
//     carries @IsOptional()/@ValidateIf(), has a default value, or comes from a mapped type that made it optional
//     (PartialType), because that is what the global ValidationPipe enforces (class-validator checks a missing property
//     unless it is marked optional). Request objects get `additionalProperties: false` (forbidNonWhitelisted);
//   - the success status (@HttpCode, else 201 for POST and 200 otherwise) and the response body: the handler's return type,
//     awaited, converted to JSON Schema as JSON.stringify would serialise it (Date -> date-time string, toJSON honoured,
//     methods, accessors, private and static members dropped). @Res() without passthrough: the handler writes the response
//     itself, so the body is unknown;
//   - who can call it: `security` when JwtAuthGuard applies, `x-mobile-application` (the @MobileApplication targets: the
//     Staff app `staff_app`, the Venue manager app `venue_manager_app`; no argument = both), `x-manager-application`.
// What it cannot see: anything decided at run time (a handler returning `any`, interceptors that rewrite the body, guards
// added by a module). Those come out as an unconstrained schema `{}`, which the comparer never reports as a change.
// Fails closed: no controller found, an unreadable tree, or @nestjs/common not resolvable (every type would silently become
// `any`) exits 1.
//
// Node built-ins plus the repository's `typescript` (a root devDependency, installed by yarn-install).

const fs = require('node:fs');
const path = require('node:path');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    if (!['--root', '--out', '--modules-root'].includes(k) || argv[i + 1] === undefined) {
      throw new Error(`usage: --root <tree> --out <file> [--modules-root <dir>] (bad argument ${k})`);
    }
    args[k.slice(2)] = path.resolve(argv[i + 1]);
  }
  if (!args.root || !args.out) throw new Error('usage: --root <tree> --out <file> [--modules-root <dir>]');
  args['modules-root'] = args['modules-root'] || args.root;
  return args;
}

const HTTP_DECORATORS = { Get: 'get', Post: 'post', Put: 'put', Patch: 'patch', Delete: 'delete', Sse: 'get', Head: 'head', Options: 'options' };
const OPTIONAL_DECORATORS = new Set(['IsOptional', 'ValidateIf']);
const ALL_MOBILE_TARGETS = ['staff_app', 'venue_manager_app'];
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function listTs(dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === '__tests__' || e.name === 'node_modules') continue;
      listTs(p, acc);
    } else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts') && !/\.(spec|test)\.ts$/.test(e.name)) acc.push(p);
  }
  return acc.sort();
}

function createProgram(ts, root, modulesRoot) {
  const serverSrc = path.join(root, 'packages/rab-server/src');
  if (!fs.existsSync(serverSrc)) throw new Error(`no packages/rab-server/src under ${root}`);
  const rootNames = listTs(serverSrc).filter((f) => f.endsWith('.controller.ts'));
  if (!rootNames.length) throw new Error(`no *.controller.ts under ${serverSrc}`);
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    lib: ['lib.es2022.d.ts'],
    strict: true,
    experimentalDecorators: true,
    esModuleInterop: true,
    resolveJsonModule: true,
    skipLibCheck: true,
    noEmit: true,
    types: ['node'],
    typeRoots: [path.join(modulesRoot, 'node_modules/@types')],
    baseUrl: root,
    // Each tree's own @rab/shared source, so a change to a shared type in the pull request is seen on the head side only.
    paths: { '@rab/shared': ['packages/rab-shared/src/index.ts'] },
  };
  const host = ts.createCompilerHost(options, true);
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
  host.resolveModuleNameLiterals = (literals, containingFile, redirectedReference, opts) =>
    literals.map((lit) => {
      const name = lit.text;
      let r = ts.resolveModuleName(name, containingFile, opts, host, undefined, redirectedReference);
      const relative = name.startsWith('.') || path.isAbsolute(name);
      if (!r.resolvedModule && !relative && modulesRoot !== root && path.resolve(containingFile).startsWith(rootPrefix)) {
        // A package import from the archived base tree: resolve it as if the file sat at the same place in modules-root.
        const mirrored = path.join(modulesRoot, path.relative(root, path.resolve(containingFile)));
        r = ts.resolveModuleName(name, mirrored, opts, host, undefined, redirectedReference);
      }
      return r;
    });
  return { program: ts.createProgram({ rootNames, options, host }), serverSrc, host };
}

function extract(ts, root, modulesRoot = root) {
  const { program, serverSrc, host } = createProgram(ts, root, modulesRoot);
  const checker = program.getTypeChecker();
  const opts = program.getCompilerOptions();

  const probe = (from) => ts.resolveModuleName('@nestjs/common', from, opts, host).resolvedModule;
  if (!probe(path.join(serverSrc, 'main.ts')) && !probe(path.join(modulesRoot, path.relative(root, serverSrc), 'main.ts'))) {
    throw new Error('@nestjs/common does not resolve: install the workspace (yarn-install) or pass --modules-root');
  }

  const decoratorsOf = (node) => (ts.canHaveDecorators(node) ? ts.getDecorators(node) || [] : []);
  const decoName = (d) => {
    const e = ts.isCallExpression(d.expression) ? d.expression.expression : d.expression;
    return ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : e.getText();
  };
  const decoArgs = (d) => (ts.isCallExpression(d.expression) ? [...d.expression.arguments] : []);
  const stringsOf = (node) => {
    if (!node) return [];
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap(stringsOf);
    if (ts.isObjectLiteralExpression(node)) {
      const p = node.properties.find((x) => ts.isPropertyAssignment(x) && x.name.getText() === 'path');
      return p ? stringsOf(p.initializer) : [];
    }
    const t = checker.getTypeAtLocation(node);
    return t.isStringLiteral() ? [t.value] : [];
  };
  const numberOf = (node) => {
    if (!node) return undefined;
    if (ts.isNumericLiteral(node)) return Number(node.text);
    const c = ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) ? checker.getConstantValue(node) : undefined;
    if (typeof c === 'number') return c;
    const t = checker.getTypeAtLocation(node);
    return t.isNumberLiteral() ? t.value : undefined;
  };

  // ---- types -> JSON Schema ----------------------------------------------------------------------------------------
  const NULLISH = ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void;
  const components = {};
  const componentNames = new Map(); // ts.Type -> component name
  const usedNames = new Map(); // base name -> count
  const isLibDecl = (decl) => program.isSourceFileDefaultLibrary(decl.getSourceFile());
  const namedSymbolOf = (type) => {
    const alias = type.aliasSymbol;
    if (alias && alias.declarations?.length && !alias.declarations.some(isLibDecl)) return alias;
    const sym = type.getSymbol();
    if (!sym || !sym.declarations?.length || sym.declarations.some(isLibDecl)) return undefined;
    return sym.declarations.some((d) => ts.isClassDeclaration(d) || ts.isInterfaceDeclaration(d)) ? sym : undefined;
  };
  const sanitize = (s) => s.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '') || 'Anonymous';
  const isFunctionLike = (t) => t.getCallSignatures().length > 0 && t.getProperties().length === 0;
  const unionParts = (type) => (type.isUnion() ? type.types : [type]);
  const isBoolLit = (t) => (t.flags & ts.TypeFlags.BooleanLiteral) !== 0;
  const boolValue = (t) => checker.typeToString(t) === 'true';

  function toSchema(type, ctx, depth = 0) {
    if (depth > 40) return {};
    const f = type.flags;
    if (f & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.TypeParameter | ts.TypeFlags.ESSymbolLike)) return {};
    if (f & ts.TypeFlags.Boolean) return { type: 'boolean' };
    if (type.isUnion()) return unionSchema(type, ctx, depth);
    if (type.isStringLiteral()) return { type: 'string', enum: [type.value] };
    if (f & ts.TypeFlags.StringLike) return { type: 'string' };
    if (type.isNumberLiteral()) return { type: 'number', enum: [type.value] };
    if (f & ts.TypeFlags.NumberLike) return { type: 'number' };
    if (f & ts.TypeFlags.BigIntLike) return { type: 'integer', format: 'int64' };
    if (isBoolLit(type)) return { type: 'boolean', enum: [boolValue(type)] };
    if (f & NULLISH) return {};
    if (type.isIntersection() || f & ts.TypeFlags.Object) return objectSchema(type, ctx, depth);
    return {};
  }

  function unionSchema(type, ctx, depth) {
    const parts = unionParts(type);
    // `undefined` only makes a property optional (isRequired); JSON has no undefined. `null` is a value: nullable.
    const nullable = parts.some((p) => p.flags & ts.TypeFlags.Null);
    const rest = parts.filter((p) => !(p.flags & NULLISH));
    const bools = rest.filter(isBoolLit);
    const schemas = rest.filter((p) => !isBoolLit(p)).map((p) => toSchema(p, ctx, depth + 1));
    if (bools.length === 2) schemas.push({ type: 'boolean' });
    else if (bools.length === 1) schemas.push({ type: 'boolean', enum: [boolValue(bools[0])] });
    let s;
    if (!schemas.length || schemas.some((x) => Object.keys(x).length === 0)) s = {};
    else if (schemas.length === 1) s = schemas[0];
    else if (schemas.every((x) => x.type === 'string' && !x.format)) {
      s = schemas.every((x) => x.enum) ? { type: 'string', enum: [...new Set(schemas.flatMap((x) => x.enum))].sort(byName) } : { type: 'string' };
    } else if (schemas.every((x) => x.type === 'number' && x.enum)) {
      s = { type: 'number', enum: [...new Set(schemas.flatMap((x) => x.enum))].sort((a, b) => a - b) };
    } else {
      const uniq = new Map(schemas.map((x) => [JSON.stringify(x), x]));
      s = uniq.size === 1 ? [...uniq.values()][0] : { oneOf: [...uniq.keys()].sort(byName).map((k) => uniq.get(k)) };
    }
    if (nullable && Object.keys(s).length) s = s.$ref ? { allOf: [s], nullable: true } : { ...s, nullable: true };
    return s;
  }

  function objectSchema(type, ctx, depth) {
    const symName = type.getSymbol()?.getName();
    if (symName === 'Date') return { type: 'string', format: 'date-time' };
    if (['Buffer', 'Uint8Array', 'ReadableStream', 'StreamableFile', 'Readable'].includes(symName)) return { type: 'string', format: 'binary' };
    if (symName === 'Promise') {
      const awaited = checker.getAwaitedType(type);
      return awaited && awaited !== type ? toSchema(awaited, ctx, depth + 1) : {};
    }
    if (symName === 'Observable') return {};
    if (['Map', 'Set', 'WeakMap', 'WeakSet'].includes(symName)) return { type: 'object' };
    if (checker.isTupleType(type)) {
      const uniq = new Map(checker.getTypeArguments(type).map((a) => toSchema(a, ctx, depth + 1)).map((x) => [JSON.stringify(x), x]));
      return { type: 'array', items: uniq.size === 1 ? [...uniq.values()][0] : uniq.size === 0 ? {} : { oneOf: [...uniq.keys()].sort(byName).map((k) => uniq.get(k)) } };
    }
    if (checker.isArrayType(type)) {
      const arg = checker.getTypeArguments(type)[0];
      return { type: 'array', items: arg ? toSchema(arg, ctx, depth + 1) : {} };
    }
    const toJSON = type.getProperty('toJSON');
    if (toJSON) {
      const sig = checker.getTypeOfSymbol(toJSON).getCallSignatures()[0];
      if (sig) return toSchema(checker.getReturnTypeOfSignature(sig), ctx, depth + 1);
    }
    if (isFunctionLike(type)) return {};

    if (ctx.mode === 'response' && namedSymbolOf(type)) {
      let name = componentNames.get(type);
      if (!name) {
        const base = sanitize(checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation));
        const n = (usedNames.get(base) || 0) + 1;
        usedNames.set(base, n);
        name = n === 1 ? base : `${base}_${n}`;
        componentNames.set(type, name);
        components[name] = {}; // reserved first: a recursive type refers to itself
        components[name] = inlineObject(type, ctx, depth);
      }
      return { $ref: `#/components/schemas/${name}` };
    }
    // Request DTOs are small and inlined; a self-referencing DTO stops at the repeat.
    if (ctx.stack.has(type)) return {};
    ctx.stack.add(type);
    try {
      return inlineObject(type, ctx, depth);
    } finally {
      ctx.stack.delete(type);
    }
  }

  const MODIFIER_SKIP = ts.ModifierFlags.Private | ts.ModifierFlags.Protected | ts.ModifierFlags.Static;

  function dataProperties(type) {
    const out = [];
    for (const p of checker.getPropertiesOfType(type)) {
      const name = p.getName();
      if (name.startsWith('__@') || name.startsWith('#')) continue;
      if (p.flags & (ts.SymbolFlags.Method | ts.SymbolFlags.GetAccessor | ts.SymbolFlags.SetAccessor)) continue;
      const decls = p.declarations || [];
      if (decls.some((d) => ts.getCombinedModifierFlags(d) & MODIFIER_SKIP)) continue;
      const pt = checker.getTypeOfSymbol(p);
      if (isFunctionLike(pt)) continue;
      out.push({ name, symbol: p, type: pt, decls });
    }
    return out.sort((a, b) => byName(a.name, b.name));
  }

  function inlineObject(type, ctx, depth) {
    const properties = {};
    const required = [];
    for (const { name, symbol, type: pt, decls } of dataProperties(type)) {
      const decorators = decls.flatMap((d) => decoratorsOf(d));
      let s = toSchema(pt, ctx, depth + 1);
      if (ctx.mode === 'request') s = refineFromValidators(s, decorators);
      properties[name] = s;
      if (isRequired(symbol, pt, decls, decorators, ctx.mode)) required.push(name);
    }
    const schema = { type: 'object', properties };
    if (required.length) schema.required = required;
    const index = checker.getIndexInfosOfType(type).find((i) => i.keyType.flags & (ts.TypeFlags.String | ts.TypeFlags.Number));
    if (index) schema.additionalProperties = toSchema(index.type, ctx, depth + 1);
    // The global ValidationPipe runs with forbidNonWhitelisted: an undeclared request field is a 400.
    else if (ctx.mode === 'request') schema.additionalProperties = false;
    return schema;
  }

  function isRequired(symbol, pt, decls, decorators, mode) {
    const tsOptional = (symbol.flags & ts.SymbolFlags.Optional) !== 0;
    if (mode === 'request') {
      if (decorators.some((d) => OPTIONAL_DECORATORS.has(decoName(d)))) return false;
      // PartialType & co.: the property is optional on the mapped type although its declaration has no `?`.
      if (tsOptional && !decls.some((d) => d.questionToken)) return false;
      if (decls.length && decls.every((d) => ts.isPropertyDeclaration(d) && d.initializer)) return false; // a default value
      return true;
    }
    if (tsOptional) return false;
    return !unionParts(pt).some((p) => p.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void));
  }

  function refineFromValidators(schema, decorators) {
    const s = { ...schema };
    const target = s.type === 'array' && s.items ? (s.items = { ...s.items }) : s;
    const names = new Set(decorators.map(decoName));
    if (names.has('IsInt') && (target.type === 'number' || target.type === 'string' || !target.type)) target.type = 'integer';
    if (names.has('IsUUID') && target.type === 'string') target.format = 'uuid';
    if (names.has('IsEmail') && target.type === 'string') target.format = 'email';
    if ((names.has('IsISO8601') || names.has('IsDateString')) && target.type === 'string') target.format = 'date-time';
    const isIn = decorators.find((d) => decoName(d) === 'IsIn');
    const arg = isIn && decoArgs(isIn)[0];
    if (arg && ts.isArrayLiteralExpression(arg)) {
      const values = arg.elements.map((e) => (ts.isStringLiteralLike(e) ? e.text : ts.isNumericLiteral(e) ? Number(e.text) : undefined));
      if (values.length && values.every((v) => v !== undefined)) target.enum = [...new Set(values)].sort(byName);
    }
    return s;
  }

  // ---- controllers ---------------------------------------------------------------------------------------------------
  const guardNames = (decorators) => decorators.filter((d) => decoName(d) === 'UseGuards').flatMap((d) => decoArgs(d).map((a) => a.getText()));
  const mobileTargets = (decorators) => {
    const out = new Set();
    for (const d of decorators.filter((x) => decoName(x) === 'MobileApplication')) {
      const args = decoArgs(d).flatMap(stringsOf);
      for (const t of args.length ? args : ALL_MOBILE_TARGETS) out.add(t);
    }
    return out;
  };
  const joinPath = (...parts) =>
    ('/' + parts.filter(Boolean).join('/')).replace(/\/+/g, '/').replace(/(.)\/$/, '$1').replace(/:([A-Za-z0-9_]+)\??/g, '{$1}');

  function buildOperation({ member, decos, classGuards, classMobile, classManager, handler, rel, sse, verb }) {
    const op = { operationId: handler, 'x-source': rel };
    if ([...classGuards, ...guardNames(decos)].some((g) => /\bJwtAuthGuard\b/.test(g))) op.security = [{ bearer: [] }];
    const mobile = new Set([...classMobile, ...mobileTargets(decos)]);
    if (mobile.size) op['x-mobile-application'] = [...mobile].sort();
    if (classManager || decos.some((d) => decoName(d) === 'ManagerApplication')) op['x-manager-application'] = true;

    const parameters = [];
    const bodyProps = {};
    const bodyRequired = [];
    let body;
    let multipart = false;
    let writesOwnResponse = false;
    for (const param of member.parameters) {
      const pType = checker.getTypeAtLocation(param);
      for (const d of decoratorsOf(param)) {
        const n = decoName(d);
        const args = decoArgs(d);
        const name = args[0] && ts.isStringLiteralLike(args[0]) ? args[0].text : undefined;
        const pipes = args.slice(name ? 1 : 0).map((a) => a.getText()).join(' ');
        if (n === 'Param' || n === 'Query' || n === 'Headers') {
          const where = n === 'Param' ? 'path' : n === 'Query' ? 'query' : 'header';
          if (name) {
            let schema = toSchema(pType, { mode: 'request', stack: new Set() });
            if (/ParseUUIDPipe/.test(pipes)) schema = { type: 'string', format: 'uuid' };
            else if (/ParseIntPipe/.test(pipes)) schema = { type: 'integer' };
            else if (/ParseBoolPipe/.test(pipes)) schema = { type: 'boolean' };
            if (schema.nullable) {
              schema = { ...schema };
              delete schema.nullable;
            }
            // A named @Query is enforced only by a Parse*Pipe without `optional: true`; a path parameter always is.
            const required =
              where === 'path' ||
              (where === 'query' && !param.questionToken && !param.initializer && /Parse\w+Pipe/.test(pipes) && !/optional\s*:\s*true/.test(pipes) && !unionParts(pType).some((p) => p.flags & ts.TypeFlags.Undefined));
            parameters.push({ name: where === 'header' ? name.toLowerCase() : name, in: where, required, schema });
          } else if (where !== 'header') {
            const dto = toSchema(pType, { mode: 'request', stack: new Set() });
            for (const [k, v] of Object.entries(dto.properties || {})) {
              parameters.push({ name: k, in: where, required: where === 'path' || (dto.required || []).includes(k), schema: v });
            }
          }
        } else if (n === 'Body') {
          const schema = toSchema(pType, { mode: 'request', stack: new Set() });
          if (name) {
            bodyProps[name] = schema;
            if (!param.questionToken) bodyRequired.push(name);
          } else body = schema;
        } else if (n === 'UploadedFile' || n === 'UploadedFiles') {
          multipart = true;
          bodyProps[n === 'UploadedFile' ? 'file' : 'files'] =
            n === 'UploadedFile' ? { type: 'string', format: 'binary' } : { type: 'array', items: { type: 'string', format: 'binary' } };
        } else if (n === 'Res' || n === 'Response') {
          if (!/passthrough\s*:\s*true/.test(args.map((a) => a.getText()).join(' '))) writesOwnResponse = true;
        }
      }
    }
    if (parameters.length) op.parameters = parameters.sort((a, b) => byName(`${a.in} ${a.name}`, `${b.in} ${b.name}`));
    if (body || Object.keys(bodyProps).length) {
      let schema = body || { type: 'object', properties: {}, additionalProperties: false };
      if (Object.keys(bodyProps).length) {
        schema = { ...schema, type: 'object', properties: { ...(schema.properties || {}), ...bodyProps } };
        const req = [...new Set([...(schema.required || []), ...bodyRequired])].sort(byName);
        if (req.length) schema.required = req;
      }
      op.requestBody = { required: true, content: { [multipart ? 'multipart/form-data' : 'application/json']: { schema } } };
    }

    const httpCode = decos.find((d) => decoName(d) === 'HttpCode');
    const status = String((httpCode && numberOf(decoArgs(httpCode)[0])) || (verb === 'post' ? 201 : 200));
    const response = { description: 'Success' };
    if (sse) response.content = { 'text/event-stream': { schema: {} } };
    else if (writesOwnResponse) response.content = { '*/*': { schema: {} } };
    else {
      const sig = checker.getSignatureFromDeclaration(member);
      let ret = sig ? checker.getReturnTypeOfSignature(sig) : undefined;
      if (ret) ret = checker.getAwaitedType(ret) || ret;
      const empty = !ret || unionParts(ret).every((p) => p.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined));
      if (!empty && status !== '204') response.content = { 'application/json': { schema: toSchema(ret, { mode: 'response', stack: new Set() }) } };
    }
    op.responses = { [status]: response };
    return op;
  }

  const paths = {};
  const seen = new Map();
  let controllerCount = 0;
  const serverPrefix = path.resolve(serverSrc) + path.sep;
  for (const sf of [...program.getSourceFiles()].sort((a, b) => byName(a.fileName, b.fileName))) {
    const abs = path.resolve(sf.fileName);
    if (!abs.startsWith(serverPrefix) || sf.isDeclarationFile) continue;
    const rel = path.relative(serverSrc, abs).split(path.sep).join('/');
    if (rel.split('/').includes('__tests__') || /\.(spec|test)\.ts$/.test(rel)) continue;
    ts.forEachChild(sf, function visit(node) {
      if (!ts.isClassDeclaration(node)) return ts.forEachChild(node, visit);
      const classDecos = decoratorsOf(node);
      const ctrl = classDecos.find((d) => decoName(d) === 'Controller');
      if (!ctrl) return undefined;
      controllerCount++;
      const prefixes = stringsOf(decoArgs(ctrl)[0]);
      const classGuards = guardNames(classDecos);
      const classMobile = mobileTargets(classDecos);
      const classManager = classDecos.some((d) => decoName(d) === 'ManagerApplication');
      const className = node.name ? node.name.text : 'AnonymousController';
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member)) continue;
        const decos = decoratorsOf(member);
        const handler = `${className}.${member.name.getText()}`;
        for (const h of decos.filter((d) => HTTP_DECORATORS[decoName(d)])) {
          const verb = HTTP_DECORATORS[decoName(h)];
          const subPaths = stringsOf(decoArgs(h)[0]);
          for (const prefix of prefixes.length ? prefixes : ['']) {
            for (const sub of subPaths.length ? subPaths : ['']) {
              const route = joinPath(prefix, sub);
              const key = `${verb.toUpperCase()} ${route}`;
              if (seen.has(key)) {
                process.stderr.write(`note: ${key} is declared twice (${seen.get(key)}, ${rel} ${handler}); keeping the first\n`);
                continue;
              }
              seen.set(key, `${rel} ${handler}`);
              (paths[route] ||= {})[verb] = buildOperation({ member, decos, classGuards, classMobile, classManager, handler, rel, sse: decoName(h) === 'Sse', verb });
            }
          }
        }
      }
      return undefined;
    });
  }
  if (!controllerCount) throw new Error('no @Controller class found');

  const sortedPaths = {};
  for (const k of Object.keys(paths).sort(byName)) {
    sortedPaths[k] = {};
    for (const v of Object.keys(paths[k]).sort(byName)) sortedPaths[k][v] = paths[k][v];
  }
  const sortedSchemas = {};
  for (const k of Object.keys(components).sort(byName)) sortedSchemas[k] = components[k];
  return {
    openapi: '3.0.3',
    info: { title: 'Crewflow REST API (static extract for ci-breaking-changes, never served)', version: '0' },
    paths: sortedPaths,
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } }, schemas: sortedSchemas },
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const ts = require('typescript');
  const doc = extract(ts, args.root, args['modules-root']);
  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  fs.writeFileSync(args.out, JSON.stringify(doc, null, 2) + '\n');
  const ops = Object.values(doc.paths).reduce((n, p) => n + Object.keys(p).length, 0);
  process.stdout.write(`${args.out}: ${ops} operations, ${Object.keys(doc.components.schemas).length} response schemas\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (e) {
    process.stderr.write(`extract-openapi: ${e.message}\n`);
    process.exit(1);
  }
}

module.exports = { extract, parseArgs };
