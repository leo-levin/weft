import ohm from 'ohm-js';
import fs from 'fs';
import * as AST from './ast.js';

const grammarText = fs.readFileSync('grammar/weft.ohm', 'utf-8');
const grammar = ohm.grammar(grammarText);

const semantics = grammar.createSemantics().addOperation('toAST', {

  Program(stmts) {
    return new AST.Program(stmts.toAST());
  },

  BundleDecl(name, _lb, outputs, _rb, _eq, expr) {
    return new AST.BundleDecl(
      name.sourceString,
      outputs.toAST(),
      expr.toAST()
    );
  },

  SpindleDef(_spindle, name, _lp, params, _rp, _lb, body, _rb) {
    return new AST.SpindleDef(
      name.sourceString,
      params.toAST()[0] || [],
      body.toAST()
    );
  },

  identList(first, _commas, rest) {
    return [first.sourceString, ...rest.toAST()];
  },

  BodyStmt_bundleDecl(decl) {
    return decl.toAST();
  },

  BodyStmt_returnAssign(_return, _at, index, _eq, expr) {
    return new AST.ReturnAssign(
      parseInt(index.sourceString),
      expr.toAST()
    );
  },

  ChainExpr_chain(base, _arrows, patterns) {
    return new AST.ChainExpr(base.toAST(), patterns.toAST());
  },

  ChainExpr_base(expr) {
    return expr.toAST();
  },

  ComparisonExpr(first, ops, rest) {
    let result = first.toAST();
    const opsList = ops.toAST();
    const restList = rest.toAST();

    for (let i = 0; i < opsList.length; i++) {
      result = new AST.BinaryOp(result, opsList[i], restList[i]);
    }

    return result;
  },

  compareOp(_op) {
    return this.sourceString;
  },

  AddExpr(first, ops, rest) {
    let result = first.toAST();
    const opsList = ops.toAST();
    const restList = rest.toAST();

    for (let i = 0; i < opsList.length; i++) {
      result = new AST.BinaryOp(result, opsList[i], restList[i]);
    }

    return result;
  },

  addOp(_op) {
    return this.sourceString;
  },

  MultExpr(first, ops, rest) {
    let result = first.toAST();
    const opsList = ops.toAST();
    const restList = rest.toAST();

    for (let i = 0; i < opsList.length; i++) {
      result = new AST.BinaryOp(result, opsList[i], restList[i]);
    }

    return result;
  },

  multOp(_op) {
    return this.sourceString;
  },

  ExpoExpr(first, _carets, rest) {
    const restList = rest.toAST();

    if (restList.length === 0) {
      return first.toAST();
    }

    let result = restList[restList.length - 1];
    for (let i = restList.length - 2; i >= 0; i--) {
      result = new AST.BinaryOp(restList[i], '^', result);
    }

    return new AST.BinaryOp(first.toAST(), '^', result);
  },

  UnaryExpr_negate(_minus, operand) {
    return new AST.UnaryOp('-', operand.toAST());
  },

  UnaryExpr_base(expr) {
    return expr.toAST();
  },

  PrimaryExpr_paren(_lp, expr, _rp) {
    return expr.toAST();
  },

  PrimaryExpr_bundleLit(bundle) {
    return bundle.toAST();
  },

  PrimaryExpr_call(call) {
    return call.toAST();
  },

  PrimaryExpr_remap(remap) {
    return remap.toAST();
  },

  PrimaryExpr_strandAccess(access) {
    return access.toAST();
  },

  PrimaryExpr_number(num) {
    return num.toAST();
  },

  PrimaryExpr_ident(id) {
    return id.toAST();
  },


  StrandAccess_name(bundle, _at, name) {
    return new AST.StrandAccess(
      bundle.sourceString,
      { type: 'name', value: name.sourceString }
    );
  },

  StrandAccess_index(bundle, _at, index) {
    return new AST.StrandAccess(
      bundle.sourceString,
      { type: 'index', value: parseInt(index.sourceString) }
    );
  },

  StrandAccess_expr(bundle, _at, _lp, expr, _rp) {
    return new AST.StrandAccess(
      bundle.sourceString,
      { type: 'expr', value: expr.toAST() }
    );
  },

  // REMAP
  RemapExpr(base, _tilde, _lp, args, _rp) {
    return new AST.RemapExpr(base.toAST(), args.toAST());
  },

  RemapArgList(first, _commas, rest) {
    return [first.toAST(), ...rest.toAST()];
  },

  RemapArg(domain, _colon, expr) {
    return new AST.RemapArg(domain.sourceString, expr.toAST());
  },


  BundleLit(_lb, exprs, _rb) {
    return new AST.BundleLit(exprs.toAST());
  },

  ExprList(first, _commas, rest) {
    return [first.toAST(), ...rest.toAST()];
  },


  SpindleCall(name, _lp, args, _rp) {
    return new AST.SpindleCall(
      name.sourceString,
      args.toAST()[0] || []
    );
  },


  PatternBlock(_lb, outputs, _rb) {
    return new AST.PatternBlock(outputs.toAST());
  },

  PatternOutputList(first, _commas, rest) {
    return [first.toAST(), ...rest.toAST()];
  },

  PatternOutput_iterator(_atat) {
    return new AST.PatternOutput('iterator', null);
  },

  PatternOutput_expr(expr) {
    return new AST.PatternOutput('expr', expr.toAST());
  },

  // TERMINALS
  Number(_intPart, _dot, _fracPart) {
    return new AST.NumberLit(parseFloat(this.sourceString));
  },

  ident(_first, _rest) {
    return new AST.Identifier(this.sourceString);
  },

});


export function parse(sourceCode) {
  const match = grammar.match(sourceCode);

  if (match.failed()) {
    throw new Error(match.message);
  }

  return semantics(match).toAST();
}