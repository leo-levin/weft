// ast.js

export class Program {
  constructor(statements) {
    this.statements = statements;
  }

  deconstruct() {
    return [this.statements];
  }
}

export class BundleDecl {
  constructor(name, outputs, expr) {
    this.name = name;
    this.outputs = outputs;
    this.expr = expr;
  }

  deconstruct() {
    return [this.name, this.outputs, this.expr];
  }
}

export class SpindleDef {
  constructor(name, params, body) {
    this.name = name;
    this.params = params;
    this.body = body;
  }

  deconstruct() {
    return [this.name, this.params, this.body];
  }
}

export class ReturnAssign {
  constructor(index, expr) {
    this.index = index;
    this.expr = expr;
  }

  deconstruct() {
    return [this.index, this.expr];
  }
}

export class NumberLit {
  constructor(value) {
    this.value = value;
  }

  deconstruct() {
    return [this.value];
  }
}

export class Identifier {
  constructor(name) {
    this.name = name;
  }

  deconstruct() {
    return [this.name];
  }
}

export class BundleLit {
  constructor(elements) {
    this.elements = elements;
  }

  deconstruct() {
    return [this.elements];
  }
}

export class StrandAccess {
  constructor(bundle, accessor) {
    this.bundle = bundle;      // string or null for bare access
    this.accessor = accessor;  // string (name), number (index), or AST node (expr)
  }

  deconstruct() {
    return [this.bundle, this.accessor];
  }
}


export class BinaryOp {
  constructor(left, op, right) {
    this.left = left;
    this.op = op;
    this.right = right;
  }

  deconstruct() {
    return [this.left, this.op, this.right];
  }
}

export class UnaryOp {
  constructor(op, operand) {
    this.op = op;
    this.operand = operand;
  }

  deconstruct() {
    return [this.op, this.operand];
  }
}

export class SpindleCall {
  constructor(name, args) {
    this.name = name;
    this.args = args;
  }

  deconstruct() {
    return [this.name, this.args];
  }
}

export class CallExtract {
  constructor(call, index) {
    this.call = call;    // SpindleCall
    this.index = index;  // number — which return value to extract
  }

  deconstruct() {
    return [this.call, this.index];
  }
}

export class RemapExpr {
  constructor(base, remappings) {
    this.base = base;
    this.remappings = remappings;
  }

  deconstruct() {
    return [this.base, this.remappings];
  }
}

export class ChainExpr {
  constructor(base, patterns) {
    this.base = base;
    this.patterns = patterns;
  }

  deconstruct() {
    return [this.base, this.patterns];
  }
}

// ============================================================================
// SUPPORTING STRUCTURES
// ============================================================================

export class RemapArg {
  constructor(domain, expr) {
    this.domain = domain;
    this.expr = expr;
  }

  deconstruct() {
    return [this.domain, this.expr];
  }
}

export class PatternBlock {
  constructor(outputs) {
    this.outputs = outputs;
  }

  deconstruct() {
    return [this.outputs];
  }
}

export class PatternOutput {
  constructor(type, value) {
    this.type = type;    // 'iterator' | 'expr'
    this.value = value;  // null for iterator, Expr for expr
  }

  deconstruct() {
    return [this.type, this.value];
  }
}