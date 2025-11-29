// lower.js — Transform AST → IR
//
// This performs semantic analysis and lowers the AST to IR:
// - Resolves strand names to indices
// - Desugars chain expressions
// - Checks arities and catches errors
// - Topologically sorts bundles by dependency

import * as IR from './ir.js';
import * as AST from './ast.js';
import { match, _, inst } from '../match.js';

// Built-in functions (not user-defined spindles)
const BUILTINS = new Set([
  'sin', 'cos', 'tan', 'abs', 'floor', 'ceil', 'sqrt', 'pow',
  'min', 'max', 'lerp', 'clamp', 'step', 'smoothstep', 'fract', 'mod'
]);

// The "me" bundle — built-in pixel coordinates
const ME_STRANDS = { x: 0, y: 1, u: 2, v: 3, w: 4, h: 5 };

export function lower(ast) {
  const ctx = new LoweringContext();
  return ctx.lowerProgram(ast);
}

class LoweringContext {
  constructor() {
    this.bundles = new Map();
    this.spindles = new Map();
    this.bundleInfo = new Map();
    this.spindleInfo = new Map();
    this.declarations = [];
    this.currentScope = null;
  }

  error(msg) {
    throw new Error(msg);
  }

  // ===========================================================================
  // Program
  // ===========================================================================

  lowerProgram(ast) {
    const isBundleDecl = s => s instanceof AST.BundleDecl;
    const isSpindleDef = s => s instanceof AST.SpindleDef;

    // First pass: collect declarations and compute widths
    for (const stmt of ast.statements) {
      match(stmt,
        isBundleDecl, (s) => this.registerBundle(s),
        isSpindleDef, (s) => this.registerSpindle(s),
        _, (n) => {}
      );
    }

    // Second pass: lower bodies
    for (const stmt of ast.statements) {
      match(stmt,
        isBundleDecl, (s) => this.lowerBundleDecl(s),
        isSpindleDef, (s) => this.lowerSpindleDef(s),
        _, (n) => {}
      );
    }

    // Topological sort
    const order = this.topologicalSort();
    return new IR.IRProgram(this.bundles, this.spindles, order);
  }

  // ===========================================================================
  // Registration (first pass)
  // ===========================================================================

  registerBundle(decl) {
    const isNum = n => typeof n === 'number';
    let info = this.bundleInfo.get(decl.name) || { width: 0, strandIndex: new Map() };
    this.bundleInfo.set(decl.name, info);

    for (const output of decl.outputs) {
      match(output,
        isNum, (idx) => {
          info.width = Math.max(info.width, idx + 1);
          info.strandIndex.set(idx, idx);
        },
        _, (name) => {
          info.strandIndex.has(name) || info.strandIndex.set(name, info.width++);
        }
      );
    }
  }

  registerSpindle(def) {
    if (this.spindleInfo.has(def.name)) {
      this.error(`Duplicate spindle: ${def.name}`);
    }

    let maxIndex = -1;
    const returnIndices = new Set();

    for (const stmt of def.body) {
      match(stmt,
        inst(AST.ReturnAssign, _, _), (index, expr) => {
          returnIndices.add(index);
          maxIndex = Math.max(maxIndex, index);
        },
        _, (n) => {}
      );
    }

    // Check for gaps
    for (let i = 0; i <= maxIndex; i++) {
      if (!returnIndices.has(i)) {
        this.error(`Spindle "${def.name}" is missing return@${i} (has gap in returns)`);
      }
    }

    this.spindleInfo.set(def.name, {
      params: new Set(def.params),
      width: maxIndex + 1
    });
  }

  // ===========================================================================
  // Lowering (second pass)
  // ===========================================================================

  lowerBundleDecl(decl) {
    const isNum = n => typeof n === 'number';
    const info = this.bundleInfo.get(decl.name);
    const exprs = this.lowerExprToStrands(decl.expr, decl.outputs.length);

    const bundle = this.bundles.get(decl.name) || new IR.IRBundle(decl.name, []);
    this.bundles.set(decl.name, bundle);

    const declStrands = [];
    const strandNames = new Set();

    const upsertStrand = (strand, findFn) => {
      const idx = bundle.strands.findIndex(findFn);
      idx >= 0 ? (bundle.strands[idx] = strand) : bundle.strands.push(strand);
      return strand;
    };

    decl.outputs.forEach((output, i) => {
      const strand = match(output,
        isNum, (idx) => {
          const existing = bundle.strands.find(s => s.index === idx);
          const name = existing?.name ?? idx;
          strandNames.add(name);
          return upsertStrand(new IR.IRStrand(name, idx, exprs[i]), s => s.index === idx);
        },
        _, (name) => {
          strandNames.add(name);
          const strandIndex = info.strandIndex.get(name);
          return upsertStrand(new IR.IRStrand(name, strandIndex, exprs[i]), s => s.name === name);
        }
      );
      declStrands.push(strand);
    });

    this.declarations.push({ bundle: decl.name, strandNames, strands: declStrands });
  }

  lowerSpindleDef(def) {
    const info = this.spindleInfo.get(def.name);
    this.currentScope = {
      params: info.params,
      localBundles: new Map()  // Map<bundleName, {strandNames: Set, strandIndex: Map}>
    };

    const locals = [];  // IRBundle[]
    const returns = new Array(info.width).fill(null);

    for (const stmt of def.body) {
      match(stmt,
        inst(AST.BundleDecl, _, _, _), (name, outputs, expr) => {
          // Create IRBundle for local bundle
          const width = outputs.length;
          const exprs = this.lowerLocalBundleExpr(expr, width);
          const strands = [];
          const strandIndex = new Map();

          outputs.forEach((output, i) => {
            const strandName = typeof output === 'number' ? output : output;
            strandIndex.set(strandName, i);
            strands.push(new IR.IRStrand(strandName, i, exprs[i]));
          });

          const localBundle = new IR.IRBundle(name, strands);
          locals.push(localBundle);

          // Track for name resolution
          this.currentScope.localBundles.set(name, { strandIndex });
        },
        inst(AST.ReturnAssign, _, _), (index, expr) => {
          const width = this.inferWidth(expr);
          if (width !== 1) {
            this.error(`In spindle "${def.name}": return@${index} expects 1 value, but got ${width}`);
          }
          returns[index] = this.lowerExpr(expr);
        },
        _, (_n) => {}
      );
    }

    this.currentScope = null;
    this.spindles.set(def.name, new IR.IRSpindle(def.name, def.params, locals, returns));
  }

  // Lower expression to multiple strands for local bundle (inside spindle)
  lowerLocalBundleExpr(expr, expectedWidth) {
    return match(expr,
      inst(AST.BundleLit, _), (elements) => {
        const result = [];
        for (const el of elements) {
          const elWidth = this.inferWidth(el);
          if (elWidth === 1) {
            result.push(this.lowerExpr(el));
          } else {
            result.push(...this.lowerLocalBundleExpr(el, elWidth));
          }
        }
        if (result.length !== expectedWidth) {
          this.error(`Width mismatch: expected ${expectedWidth} strands, got ${result.length}`);
        }
        return result;
      },

      _, (_n) => {
        if (expectedWidth === 1) return [this.lowerExpr(expr)];
        this.error(`Cannot use ${expr.constructor.name} as multi-strand expression in local bundle`);
      }
    );
  }

  // ===========================================================================
  // Expression lowering
  // ===========================================================================

  lowerExprToStrands(expr, expectedWidth) {
    return match(expr,
      inst(AST.BundleLit, _), (elements) => {
        const result = [];
        for (const el of elements) {
          const elWidth = this.inferWidth(el);
          if (elWidth === 1) {
            result.push(this.lowerExpr(el));
          } else {
            result.push(...this.lowerExprToStrands(el, elWidth));
          }
        }
        if (result.length !== expectedWidth) {
          this.error(`Width mismatch: expected ${expectedWidth} strands, got ${result.length}`);
        }
        return result;
      },

      inst(AST.ChainExpr, _, _), (base, patterns) => {
        return this.lowerChainExpr(expr, expectedWidth);
      },

      inst(AST.SpindleCall, _, _), (name, args) => {
        const spindleInfo = this.spindleInfo.get(name);
        if (!spindleInfo && !BUILTINS.has(name)) {
          this.error(`Unknown spindle: ${name}`);
        }
        const width = spindleInfo ? spindleInfo.width : 1;
        if (width !== expectedWidth) {
          this.error(`Width mismatch: spindle "${name}" returns ${width} values, expected ${expectedWidth}`);
        }
        const irArgs = args.map(a => this.lowerExpr(a));
        const call = new IR.IRCall(name, irArgs);
        return Array.from({ length: width }, (_, i) => new IR.IRExtract(call, i));
      },

      inst(AST.Identifier, 'me'), () => {
        const meNames = Object.keys(ME_STRANDS).slice(0, expectedWidth);
        if (meNames.length !== expectedWidth) {
          this.error(`Width mismatch: me has ${Object.keys(ME_STRANDS).length} strands, expected ${expectedWidth}`);
        }
        return meNames.map(n => new IR.IRStrandRef('me', n));
      },

      inst(AST.Identifier, _), (name) => {
        const bundleInfo = this.bundleInfo.get(name);
        if (!bundleInfo) this.error(`Unknown bundle: ${name}`);
        if (bundleInfo.width !== expectedWidth) {
          this.error(`Width mismatch: ${name} has ${bundleInfo.width} strands, expected ${expectedWidth}`);
        }
        return Array.from(bundleInfo.strandIndex.keys()).map(n => new IR.IRStrandRef(name, n));
      },

      _, (n) => {
        if (expectedWidth === 1) return [this.lowerExpr(expr)];
        this.error(`Cannot use ${expr.constructor.name} as bundle expression`);
      }
    );
  }

  lowerChainExpr(chain, expectedWidth) {
    const baseWidth = this.inferWidth(chain.base);
    let currentExprs = this.lowerExprToStrands(chain.base, baseWidth);

    let iteratorIndex = 0;
    for (const pattern of chain.patterns) {
      const prevExprs = currentExprs;
      iteratorIndex = 0;
      const newExprs = [];

      for (const output of pattern.outputs) {
        match(output,
          inst(AST.PatternOutput, 'iterator', _), () => {
            if (iteratorIndex >= prevExprs.length) {
              this.error(`@@ at index ${iteratorIndex} but chain only has ${prevExprs.length} strands`);
            }
            newExprs.push(prevExprs[iteratorIndex]);
            iteratorIndex++;
          },
          inst(AST.PatternOutput, 'expr', _), (value) => {
            const width = this.inferWidth(value);
            if (width === 1) {
              newExprs.push(this.lowerExprWithSubstitution(value, prevExprs));
            } else {
              // Multi-return: expand into separate strands
              newExprs.push(...this.lowerExprWithSubstitutionToStrands(value, prevExprs, width));
            }
          },
          _, (_n) => this.error(`Unknown pattern output type`)
        );
      }

      currentExprs = newExprs;
    }

    if (currentExprs.length !== expectedWidth) {
      this.error(`Width mismatch: chain produces ${currentExprs.length} strands, expected ${expectedWidth}`);
    }
    return currentExprs;
  }

  lowerExprWithSubstitutionToStrands(expr, substitutions, expectedWidth) {
    return match(expr,
      inst(AST.SpindleCall, _, _), (name, args) => {
        const irArgs = args.map(a => this.lowerExprWithSubstitution(a, substitutions));
        if (BUILTINS.has(name)) {
          // Builtins return 1 value
          return [new IR.IRBuiltin(name, irArgs)];
        }
        const info = this.spindleInfo.get(name);
        if (!info) this.error(`Unknown spindle: ${name}`);
        if (irArgs.length !== info.params.size) {
          this.error(`Spindle "${name}" expects ${info.params.size} args, got ${irArgs.length}`);
        }
        const call = new IR.IRCall(name, irArgs);
        return Array.from({ length: info.width }, (_, i) => new IR.IRExtract(call, i));
      },

      inst(AST.BundleLit, _), (elements) => {
        const result = [];
        for (const el of elements) {
          const elWidth = this.inferWidth(el);
          if (elWidth === 1) {
            result.push(this.lowerExprWithSubstitution(el, substitutions));
          } else {
            result.push(...this.lowerExprWithSubstitutionToStrands(el, substitutions, elWidth));
          }
        }
        return result;
      },

      _, (_n) => {
        if (expectedWidth === 1) {
          return [this.lowerExprWithSubstitution(expr, substitutions)];
        }
        this.error(`Cannot expand ${expr.constructor.name} to ${expectedWidth} strands in chain`);
      }
    );
  }

  inferWidth(expr) {
    return match(expr,
      inst(AST.BundleLit, _), (elements) =>
        elements.reduce((sum, el) => sum + this.inferWidth(el), 0),

      inst(AST.ChainExpr, _, _), (base, patterns) =>
        patterns.length > 0
          ? patterns[patterns.length - 1].outputs.length
          : this.inferWidth(base),

      inst(AST.Identifier, 'me'), () =>
        Object.keys(ME_STRANDS).length,

      inst(AST.Identifier, _), (name) => {
        const info = this.bundleInfo.get(name);
        return info ? info.width : this.error(`Unknown bundle: ${name}`);
      },

      inst(AST.SpindleCall, _, _), (name, args) => {
        const info = this.spindleInfo.get(name);
        if (info) return info.width;
        if (BUILTINS.has(name)) return 1;
        this.error(`Unknown spindle: ${name}`);
      },

      inst(AST.CallExtract, _, _), (_call, _idx) => 1,  // Extracting single value

      _, (_n) => 1
    );
  }

  lowerExprWithSubstitution(expr, substitutions) {
    const isNum = n => typeof n === 'number';

    return match(expr,
      inst(AST.StrandAccess, null, isNum), (idx) => {
        if (idx < 0 || idx >= substitutions.length) {
          this.error(`Strand index @${idx} out of range (chain has ${substitutions.length} strands)`);
        }
        return substitutions[idx];
      },

      inst(AST.StrandAccess, null, _), (accessor) =>
        this.error(`Bare strand access must use numeric index, got: ${accessor}`),

      inst(AST.BinaryOp, _, _, _), (left, op, right) =>
        new IR.IRBinaryOp(
          op,
          this.lowerExprWithSubstitution(left, substitutions),
          this.lowerExprWithSubstitution(right, substitutions)
        ),

      inst(AST.UnaryOp, _, _), (op, operand) =>
        new IR.IRUnaryOp(op, this.lowerExprWithSubstitution(operand, substitutions)),

      inst(AST.SpindleCall, _, _), (name, args) => {
        const irArgs = args.map(a => this.lowerExprWithSubstitution(a, substitutions));
        if (BUILTINS.has(name)) {
          return new IR.IRBuiltin(name, irArgs);
        }
        const info = this.spindleInfo.get(name);
        if (!info) this.error(`Unknown spindle: ${name}`);
        if (irArgs.length !== info.params.size) {
          this.error(`Spindle "${name}" expects ${info.params.size} args, got ${irArgs.length}`);
        }
        return new IR.IRCall(name, irArgs);
      },

      inst(AST.CallExtract, _, _), (call, index) => {
        const irCall = this.lowerExprWithSubstitution(call, substitutions);
        return new IR.IRExtract(irCall, index);
      },

      _, (_n) => this.lowerExpr(expr)
    );
  }

  lowerExpr(expr) {
    return match(expr,
      inst(AST.NumberLit, _), (value) =>
        new IR.IRNum(value),

      inst(AST.Identifier, _), (name) => {
        if (this.currentScope?.params?.has(name)) {
          return new IR.IRParam(name);
        }
        this.error(`Unknown identifier: ${name}`);
      },

      inst(AST.StrandAccess, _, _), (bundle, accessor) =>
        this.lowerStrandAccess(expr),

      inst(AST.BinaryOp, _, _, _), (left, op, right) =>
        new IR.IRBinaryOp(op, this.lowerExpr(left), this.lowerExpr(right)),

      inst(AST.UnaryOp, _, _), (op, operand) =>
        new IR.IRUnaryOp(op, this.lowerExpr(operand)),

      inst(AST.SpindleCall, _, _), (name, args) => {
        const irArgs = args.map(a => this.lowerExpr(a));
        if (BUILTINS.has(name)) {
          return new IR.IRBuiltin(name, irArgs);
        }
        const info = this.spindleInfo.get(name);
        if (!info) this.error(`Unknown spindle: ${name}`);
        if (irArgs.length !== info.params.size) {
          this.error(`Spindle "${name}" expects ${info.params.size} args, got ${irArgs.length}`);
        }
        return new IR.IRCall(name, irArgs);
      },

      inst(AST.CallExtract, _, _), (call, index) => {
        const irCall = this.lowerExpr(call);
        // Verify index is in range
        if (call instanceof AST.SpindleCall) {
          const info = this.spindleInfo.get(call.name);
          if (info && (index < 0 || index >= info.width)) {
            this.error(`Index ${index} out of range for spindle "${call.name}" (returns ${info.width} values)`);
          }
        }
        return new IR.IRExtract(irCall, index);
      },

      inst(AST.RemapExpr, _, _), (base, remappings) => {
        const irBase = this.lowerStrandAccess(base);
        const subs = new Map();
        for (const remap of remappings) {
          const domainRef = this.lowerStrandAccess(remap.domain);
          const key = `${domainRef.bundle}@${domainRef.accessor}`;
          subs.set(key, this.lowerExpr(remap.expr));
        }
        return new IR.IRRemap(irBase, subs);
      },

      _, (n) => this.error(`Cannot lower expression type: ${expr.constructor.name}`)
    );
  }

  lowerStrandAccess(expr) {
    const isStr = s => typeof s === 'string';
    const isNum = n => typeof n === 'number';
    const validMeStrand = s => typeof s === 'string' && ME_STRANDS[s] !== undefined;

    return match(expr,
      // me@name (valid)
      inst(AST.StrandAccess, 'me', validMeStrand), (name) =>
        new IR.IRStrandRef('me', name),

      // me@index
      inst(AST.StrandAccess, 'me', isNum), (idx) =>
        new IR.IRStrandRef('me', idx),

      // me@invalid
      inst(AST.StrandAccess, 'me', _), (accessor) =>
        this.error(`Unknown strand: me@${accessor}`),

      // local bundle@name (inside spindle)
      inst(AST.StrandAccess, isStr, isStr), (bundle, name) => {
        // Check local bundles first
        if (this.currentScope?.localBundles?.has(bundle)) {
          const localInfo = this.currentScope.localBundles.get(bundle);
          if (!localInfo.strandIndex.has(name)) {
            this.error(`Unknown strand in local bundle: ${bundle}@${name}`);
          }
          return new IR.IRStrandRef(bundle, name);  // Reference, not inline
        }
        // Fall back to global bundle
        const info = this.bundleInfo.get(bundle);
        if (!info) this.error(`Unknown bundle: ${bundle}`);
        if (!info.strandIndex.has(name)) this.error(`Unknown strand: ${bundle}@${name}`);
        return new IR.IRStrandRef(bundle, name);
      },

      // local bundle@index or global bundle@index
      inst(AST.StrandAccess, isStr, isNum), (bundle, idx) => {
        // Check local bundles first
        if (this.currentScope?.localBundles?.has(bundle)) {
          const localInfo = this.currentScope.localBundles.get(bundle);
          if (!localInfo.strandIndex.has(idx)) {
            this.error(`Unknown strand index in local bundle: ${bundle}@${idx}`);
          }
          return new IR.IRStrandRef(bundle, idx);  // Reference, not inline
        }
        // Fall back to global bundle
        const info = this.bundleInfo.get(bundle);
        if (!info) this.error(`Unknown bundle: ${bundle}`);
        if (idx < 0 || idx >= info.width) {
          this.error(`Strand index out of range: ${bundle}@${idx} (bundle has ${info.width} strands)`);
        }
        return new IR.IRStrandRef(bundle, idx);
      },

      // bundle@(expr) - dynamic access
      _, (n) => this.error(`Dynamic strand access not yet supported`)
    );
  }


  // ===========================================================================
  // Dependency analysis (strand-level)
  // ===========================================================================

  topologicalSort() {
    const strandToDecl = new Map();
    this.declarations.forEach((decl, idx) => {
      for (const name of decl.strandNames) {
        strandToDecl.set(`${decl.bundle}@${name}`, idx);
      }
    });

    const visited = new Set();
    const visiting = new Set();
    const order = [];

    const visit = (declIdx) => {
      if (visited.has(declIdx)) return;
      if (visiting.has(declIdx)) {
        const decl = this.declarations[declIdx];
        this.error(`Circular dependency involving: ${decl.bundle}@{${[...decl.strandNames].join(',')}}`);
      }

      visiting.add(declIdx);
      const decl = this.declarations[declIdx];
      const deps = this.findStrandDependencies(decl.strands);

      for (const dep of deps) {
        const depDeclIdx = strandToDecl.get(dep);
        if (depDeclIdx !== undefined && depDeclIdx !== declIdx) {
          visit(depDeclIdx);
        }
      }

      visiting.delete(declIdx);
      visited.add(declIdx);
      order.push({ bundle: decl.bundle, strands: [...decl.strandNames] });
    };

    for (let i = 0; i < this.declarations.length; i++) {
      visit(i);
    }

    return order;
  }

  findStrandDependencies(strands) {
    const deps = new Set();

    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node instanceof IR.IRStrandRef && node.bundle !== 'me') {
        deps.add(`${node.bundle}@${node.accessor}`);
      }
      if (node.deconstruct) {
        for (const child of node.deconstruct()) walk(child);
      }
      if (Array.isArray(node)) node.forEach(walk);
    };

    for (const strand of strands) walk(strand.expr);
    return deps;
  }
}
