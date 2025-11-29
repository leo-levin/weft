class MatchFailure extends Error {
  constructor() {
    super(':( match failed');
  }
}

const _ = {};

// Stringify a pattern for error messages (uses matchPattern directly to avoid recursion issues)
function patternToString(p) {
  if (p === _) return '_';
  if (p === null) return 'null';
  if (p === undefined) return 'undefined';
  if (typeof p === 'function') return `<${p.name || 'pred'}>`;
  if (typeof p === 'string') return `'${p}'`;
  if (typeof p === 'number') return String(p);
  if (Array.isArray(p)) return `[${p.map(patternToString).join(', ')}]`;
  if (p?.type === 'instance') return `inst(${p.cls?.name || '?'}, ${p.patterns.map(patternToString).join(', ')})`;
  if (p?.type === 'many') return `many(${patternToString(p.pattern)})`;
  if (p?.type === 'rest') return `rest()`;
  if (p?.type === 'range') return `range(${p.min}, ${p.max})`;
  if (p?.type === 'check') return `when(${patternToString(p.pattern)}, <pred>)`;
  return '?';
}

// Count expected bindings from a pattern
function countBindings(p) {
  if (p === _) return 1;
  if (typeof p === 'function') return 1;
  if (Array.isArray(p)) return p.reduce((s, x) => s + countBindings(x), 0);
  if (p?.type === 'instance') return p.patterns.reduce((s, x) => s + countBindings(x), 0);
  if (p?.type === 'many') return countBindings(p.pattern);
  if (p?.type === 'rest') return 1;
  if (p?.type === 'check') return countBindings(p.pattern);
  return 0; // literals
}

function match(value, ...args) {
  if (args.length % 2 !== 0) {
    throw new Error('patterns and functions must come in pairs!')
  };

  for (let i = 0; i < args.length; i += 2) {
    const pattern = args[i];
    const bindings = matchPattern(pattern, value)
    if (bindings !== null) {
      const func = args[i + 1];
      if (func.length !== bindings.length) {
        const idx = i / 2 + 1;
        const parts = pattern?.type === 'instance'
          ? pattern.patterns.map((p, j) => `    [${j}] ${patternToString(p)} → ${countBindings(p)}`).join('\n')
          : `    ${patternToString(pattern)} → ${countBindings(pattern)}`;
        throw new Error(
          `Arity Error in pattern #${idx}!\n` +
          `  Pattern: ${patternToString(pattern)}\n` +
          `  Handler: ${func.length} args, Bindings: ${bindings.length}\n` +
          `  Breakdown:\n${parts}`
        );
      }
      return func(...bindings)
    }
  }
  throw new MatchFailure(`No pattern matched: ${JSON.stringify(value)}`);
}

function matchPattern(pattern, value) {
  if (pattern === _) {
    return [value];
  }

  if (typeof pattern === 'function') {
    return pattern(value) ? [value] : null;
  }

  if (Array.isArray(pattern)) {
    if (!Array.isArray(value)) {
      return null;
    }

    const allBinds = [];
    let patternIndex = 0;
    let valueIndex = 0;

    while (patternIndex < pattern.length) {
      const curPattern = pattern[patternIndex];
      if (curPattern && curPattern.type === 'many') {
        const manyBinds = [];
        const innerPattern = curPattern.pattern;

        while (valueIndex < value.length) {
          const subBinds = matchPattern(innerPattern, value[valueIndex]);
          if (subBinds === null) {
            break;
          }
          manyBinds.push(subBinds);
          valueIndex++;
        }

        if (manyBinds.length === 0) {
          allBinds.push([]);
        } else {
          for (let col = 0; col < manyBinds[0].length; col++) {
            const column = manyBinds.map(row => row[col]);
            allBinds.push(column);
          }
        }
        patternIndex++;
      } else if (curPattern && curPattern.type === 'rest') {
        const remaining = value.slice(valueIndex);
        allBinds.push(remaining);
        valueIndex = value.length;
        patternIndex++;
      } else {
        if (valueIndex >= value.length) {
          return null;
        }
        const subBinds = matchPattern(curPattern, value[valueIndex]);
        if (subBinds === null) {
          return null;
        }
        allBinds.push(...subBinds);
        patternIndex++;
        valueIndex++;
      }
    }

    if (valueIndex !== value.length && !pattern.some(p => p && p.type === 'rest')) {
      return null;
    }

    return allBinds;
  }

  if (pattern && pattern.type === "instance") {
    if (!(value instanceof pattern.cls)) {
      return null
    }
    const deconstructed = value.deconstruct();

    if (pattern.patterns.length !== deconstructed.length) {
      return null;
    }

    const allBindings = [];
    for (let i = 0; i < pattern.patterns.length; i++) {
      const subBindings = matchPattern(pattern.patterns[i], deconstructed[i]);
      if (subBindings === null) {
        return null;
      }
      allBindings.push(...subBindings);
    }

    return allBindings;
  }

  if (pattern && pattern.type === "range") {
    if (typeof value === 'number' && value >= pattern.min && value <= pattern.max) {
      return [];
    }
    return null;
  }

  if (pattern && pattern.type === "check") {
    const bindings = matchPattern(pattern.pattern, value);
    if (bindings === null) {
      return null;
    }

    if (pattern.predicate(value)) {
      return bindings;
    }
    return null;
  }

  return value === pattern ? [] : null
}

function inst(cls, ...patterns) {
  return { type: "instance", cls: cls, patterns: patterns };
}

function many(pattern) {
  return { type: "many", pattern: pattern };
}

function range(min, max) {
  return {
    type: "range",
    min: min,
    max: max
  };
}

function when(pattern, predicate) {
  return {
    type: "check",
    pattern: pattern,
    predicate: predicate
  };
}

function rest(name) {
  return { type: "rest", name: name };
}

export { match, _, inst, many, range, when, rest, MatchFailure };