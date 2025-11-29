
export class IRProgram {
  constructor(bundles, spindles, order) {
    this.bundles = bundles;    // Map<string, IRBundle>
    this.spindles = spindles;  // Map<string, IRSpindle>
    this.order = order;        // {bundle, strands}[] — topologically sorted declarations
  }

  deconstruct() {
    return [Array.from(this.bundles.values()), Array.from(this.spindles.values()), this.order];
  }
}

export class IRBundle {
  constructor(name, strands) {
    this.name = name;          // string
    this.strands = strands;    // IRStrand[]
  }

  get width() {
    return this.strands.length;
  }

  deconstruct() {
    return [this.name, this.strands];
  }
}

export class IRStrand {
  constructor(name, index, expr) {
    this.name = name;          // string — original name ("r", "g", "b")
    this.index = index;        // number — position in bundle
    this.expr = expr;          // IRExpr
  }

  deconstruct() {
    return [this.name, this.index, this.expr];
  }
}

export class IRSpindle {
  constructor(name, params, locals, returns) {
    this.name = name;          // string
    this.params = params;      // string[] — parameter names
    this.locals = locals;      // IRBundle[] — local intermediate bundles
    this.returns = returns;    // IRExpr[] — return expressions
  }

  get width() {
    return this.returns.length;
  }

  deconstruct() {
    return [this.name, this.params, this.locals, this.returns];
  }
}

// =============================================================================
// Expressions
// =============================================================================

export class IRNum {
  constructor(value) {
    this.value = value;        // number
  }

  deconstruct() {
    return [this.value];
  }
}

export class IRParam {
  constructor(name) {
    this.name = name;          // string — reference to spindle parameter
  }

  deconstruct() {
    return [this.name];
  }
}

export class IRStrandRef {
  constructor(bundle, accessor) {
    this.bundle = bundle;      // string — bundle name (or null for bare @index)
    this.accessor = accessor;  // string (name) or number (index)
  }

  deconstruct() {
    return [this.bundle, this.accessor];
  }
}

export class IRBinaryOp {
  constructor(op, left, right) {
    this.op = op;              // string — "+", "-", "*", "/", "%", "^", comparisons
    this.left = left;          // IRExpr
    this.right = right;        // IRExpr
  }

  deconstruct() {
    return [this.op, this.left, this.right];
  }
}

export class IRUnaryOp {
  constructor(op, operand) {
    this.op = op;              // string — "-"
    this.operand = operand;    // IRExpr
  }

  deconstruct() {
    return [this.op, this.operand];
  }
}

export class IRCall {
  constructor(spindle, args) {
    this.spindle = spindle;
    this.args = args;          // IRExpr[]
  }

  deconstruct() {
    return [this.spindle, this.args];
  }
}

export class IRBuiltin {
  constructor(name, args) {
    this.name = name;          // string — "sin", "cos", "lerp", etc.
    this.args = args;          // IRExpr[]
  }

  deconstruct() {
    return [this.name, this.args];
  }
}

export class IRRemap {
  constructor(base, substitutions) {
    this.base = base;          // IRStrandRef — the strand being remapped
    this.substitutions = substitutions;  // Map<string, IRExpr> — coord replacements
  }

  deconstruct() {
    return [this.base, Object.fromEntries(this.substitutions)];
  }
}

export class IRExtract {
  constructor(call, index) {
    this.call = call;          // IRCall — the spindle call
    this.index = index;        // number — which return value to extract
  }

  deconstruct() {
    return [this.call, this.index];
  }
}
