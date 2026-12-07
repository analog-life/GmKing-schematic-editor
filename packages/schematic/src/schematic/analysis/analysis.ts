import nerdamer from "nerdamer/all";
import { matchDefaultSmallSignal, matchDifferentialCircuit } from "./differentialModel";
import { extractNetlist } from "../netlist";
import type { AnalysisPortSelection, AnalysisQuantity, AnalysisResult, ClosedLoopSelection, ExtractedNetlist, NetlistComponent, ProbeLoopSelection, SchematicDocument } from "../types";
import { BRANCH_CURRENT_MODELS, resolveComponentAnalysisModel } from "./componentAnalysisRegistry";
import { activeInductorCouplings } from "../inductorCouplingModel";
import { resolveSchematicNets, type NetResolution } from "../netResolution";
import { inductorTap } from "../inductorModel";
import { parseEngineeringValue } from "../../shared/engineeringUnits";
import { exactNumber, smallSignalParameters, smallSignalSetting, smallSignalTerms, smallSignalValue } from "./smallSignalModel";
import { formatAnalysisTex as toTeX } from "./analysisTex";
import { reservedAnalysisSymbol } from "./analysisSymbols";
import { simplifyRational, summarizeTransfer } from "./transferSummary";
import { clearPolynomialDenominators, dividePolynomial, exactRationalPolynomial, expandPolynomial } from "./rationalPolynomial";

type Matrix = string[][];
type SolveMode = "transfer" | "impedance";
type TestPort = { p: string; n: string; branchKey: string };

const ZERO = "0";
const ONE = "1";
const OUTPUT_SIMPLIFY_LIMIT = 40;
const MAX_EXACT_MINOR_ORDER = 12;

function simplify(expression: string) {
  if (expression.length > 16000) throw new Error("The symbolic expression exceeded the analysis budget. Try assigning numeric component values.");
  try {
    return nerdamer(expression).toString();
  } catch {
    return expression;
  }
}

function simplifyOutput(expression: string) {
  if (expression.length > OUTPUT_SIMPLIFY_LIMIT) return expression;
  const simplified = simplifyRational(expression);
  if (simplified.length > OUTPUT_SIMPLIFY_LIMIT) return simplified;
  const candidates = [simplified, expandTopLevelInverseDenominator(simplified)].filter((candidate): candidate is string => !!candidate);
  return candidates.sort((a, b) => expressionScore(a) - expressionScore(b))[0] ?? simplified;
}

function expandTopLevelInverseDenominator(expression: string) {
  if (expression.length > OUTPUT_SIMPLIFY_LIMIT) return null;
  const inner = topLevelInverseInner(expression);
  if (!inner) return null;
  try {
    return simplifyRational(`1/(expand(${inner}))`);
  } catch {
    return null;
  }
}

function topLevelInverseInner(expression: string) {
  const suffix = "^(-1)";
  const trimmed = expression.trim();
  if (!trimmed.endsWith(suffix)) return null;
  return stripWrappingParens(trimmed.slice(0, -suffix.length));
}

function stripWrappingParens(expression: string) {
  let result = expression.trim();
  while (result.startsWith("(") && result.endsWith(")") && wrapsWholeExpression(result)) {
    result = result.slice(1, -1).trim();
  }
  return result;
}

function wrapsWholeExpression(expression: string) {
  let depth = 0;
  for (let index = 0; index < expression.length; index += 1) {
    const char = expression[index];
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (depth === 0 && index < expression.length - 1) return false;
  }
  return depth === 0;
}

function expressionScore(expression: string) {
  return expression.length + (expression.match(/\^\(-1\)/g)?.length ?? 0) * 4 + (expression.match(/\^\(-/g)?.length ?? 0) * 2;
}

function rawSub(a: string, b: string) {
  if (b === ZERO) return a;
  if (a === b) return ZERO;
  return `(${a})-(${b})`;
}

function rawMul(a: string, b: string) {
  if (a === ZERO || b === ZERO) return ZERO;
  if (a === ONE) return b;
  if (b === ONE) return a;
  if (a === "-1") return rawNeg(b);
  if (b === "-1") return rawNeg(a);
  return `(${a})*(${b})`;
}

function rawDiv(a: string, b: string) {
  if (a === ZERO) return ZERO;
  if (a === b) return ONE;
  if (b === ONE) return a;
  return `(${a})/(${b})`;
}

function rawNeg(a: string) {
  if (a === ZERO) return ZERO;
  if (a === "-1") return ONE;
  return `-(${a})`;
}

function add(a: string, b: string) {
  if (a === ZERO) return b;
  if (b === ZERO) return a;
  return simplify(`(${a})+(${b})`);
}

function sub(a: string, b: string) {
  if (b === ZERO) return a;
  return simplify(`(${a})-(${b})`);
}

function mul(a: string, b: string) {
  if (a === ZERO || b === ZERO) return ZERO;
  if (a === ONE) return b;
  if (b === ONE) return a;
  return simplify(`(${a})*(${b})`);
}

function div(a: string, b: string) {
  if (a === ZERO) return ZERO;
  if (b === ONE) return a;
  return simplify(`(${a})/(${b})`);
}

function neg(a: string) {
  if (a === ZERO) return ZERO;
  return simplify(`-(${a})`);
}

function isZero(expression: string) {
  return simplify(expression) === ZERO;
}

class MnaSystem {
  readonly variables: string[] = [];
  readonly nodeVar = new Map<string, number>();
  readonly branchVar = new Map<string, number>();
  a: Matrix = [];
  z: string[] = [];

  constructor(nets: string[]) {
    nets.filter((net) => net !== "0").forEach((net) => this.addVariable(`V_${net}`, "node", net));
  }

  private addVariable(name: string, kind: "node" | "branch", key: string) {
    const index = this.variables.length;
    this.variables.push(name);
    if (kind === "node") this.nodeVar.set(key, index);
    if (kind === "branch") this.branchVar.set(key, index);
    this.a.forEach((row) => row.push(ZERO));
    this.a.push(Array.from({ length: this.variables.length }, () => ZERO));
    this.z.push(ZERO);
    return index;
  }

  addBranch(key: string) {
    const existing = this.branchVar.get(key);
    if (existing !== undefined) return existing;
    return this.addVariable(`I_${key}`, "branch", key);
  }

  private node(net: string) {
    return net === "0" ? null : this.nodeVar.get(net) ?? null;
  }

  addA(row: number | null, col: number | null, value: string) {
    if (row === null || col === null || isZero(value)) return;
    this.a[row][col] = add(this.a[row][col], value);
  }

  addZ(row: number | null, value: string) {
    if (row === null || isZero(value)) return;
    this.z[row] = add(this.z[row], value);
  }

  stampAdmittance(p: string, n: string, admittance: string) {
    if (p === n) return;
    const pIndex = this.node(p);
    const nIndex = this.node(n);
    this.addA(pIndex, pIndex, admittance);
    this.addA(nIndex, nIndex, admittance);
    this.addA(pIndex, nIndex, neg(admittance));
    this.addA(nIndex, pIndex, neg(admittance));
  }

  stampCurrentSource(p: string, n: string, current: string) {
    this.addZ(this.node(p), neg(current));
    this.addZ(this.node(n), current);
  }

  stampVoltageSource(key: string, p: string, n: string, voltage: string) {
    const branch = this.addBranch(key);
    this.addA(this.node(p), branch, ONE);
    this.addA(this.node(n), branch, "-1");
    this.addA(branch, this.node(p), ONE);
    this.addA(branch, this.node(n), "-1");
    this.addZ(branch, voltage);
    return branch;
  }

  stampImpedance(key: string, p: string, n: string, impedance: string) {
    const branch = this.stampVoltageSource(key, p, n, ZERO);
    this.addA(branch, branch, neg(impedance));
  }

  stampVcvs(key: string, p: string, n: string, cp: string, cn: string, gain: string) {
    const branch = this.stampVoltageSource(key, p, n, ZERO);
    this.addA(branch, this.node(cp), neg(gain));
    this.addA(branch, this.node(cn), gain);
  }

  stampVccs(p: string, n: string, cp: string, cn: string, gm: string) {
    if (p === n || cp === cn) return;
    this.addA(this.node(p), this.node(cp), gm);
    this.addA(this.node(p), this.node(cn), neg(gm));
    this.addA(this.node(n), this.node(cp), neg(gm));
    this.addA(this.node(n), this.node(cn), gm);
  }

  stampCccs(p: string, n: string, controlBranchKey: string, gain: string) {
    const control = this.branchVar.get(controlBranchKey);
    if (control === undefined) return;
    this.addA(this.node(p), control, gain);
    this.addA(this.node(n), control, neg(gain));
  }

  stampCcvs(key: string, p: string, n: string, controlBranchKey: string, transresistance: string) {
    const control = this.branchVar.get(controlBranchKey);
    const branch = this.stampVoltageSource(key, p, n, ZERO);
    if (control !== undefined) {
      this.addA(branch, control, neg(transresistance));
    }
  }
}

function solveLinear(system: MnaSystem) {
  let exact: Map<string, string> | undefined;
  try {
    const matrix = polynomialMatrix(system);
    exact = system.variables.length <= MAX_EXACT_MINOR_ORDER
      ? solveByMinors(system, matrix)
      : solveFractionFree(system, matrix);
  } catch {
    // Arbitrary impedance expressions may fall outside polynomial MNA.
  }
  return exact ?? solveGaussJordan(system);
}

function polynomialMatrix(system: MnaSystem, differential?: { positive: number; negative: number }): Matrix {
  return system.a.map((entries, index) => {
    const row = entries.slice();
    if (differential) {
      // Vp = Vout + Vn. Use Vout directly as an unknown so the two
      // single-ended solutions never need to be expanded and subtracted.
      row[differential.negative] = add(row[differential.negative], row[differential.positive]);
    }
    return clearPolynomialDenominators([...row, system.z[index]].map(exactRationalPolynomial));
  });
}

function solveByMinors(system: MnaSystem, matrix: Matrix, variable?: number | null) {
  // Use a common determinant for every solved variable to avoid introducing
  // a pole at the zeros of an intermediate Gaussian-elimination pivot.
  // The same row order is used for all determinants, so its permutation sign cancels.
  const size = system.variables.length;
  const rows = matrix.map(entries => ({
    entries, nonzero: entries.slice(0, size).filter(entry => entry !== ZERO).length
  })).sort((a, b) => a.nonzero - b.nonzero);
  const determinant = (replaceColumn = -1): string => {
    const minors = new Map<number, string>([[0, ONE]]);
    const expandMinor = (rowIndex: number, columns: number): string => {
      const cached = minors.get(columns);
      if (cached !== undefined) return cached;
      const row = rows[rowIndex];
      let result = ZERO;
      let sign = 1;
      for (let remaining = columns; remaining; remaining &= remaining - 1) {
        const bit = remaining & -remaining;
        const column = 31 - Math.clz32(bit);
        const entry = row.entries[column === replaceColumn ? size : column];
        if (entry !== ZERO) {
          const term = rawMul(entry, expandMinor(rowIndex + 1, columns ^ bit));
          if (term !== ZERO) result = sign > 0 ? `(${result})+(${term})` : rawSub(result, term);
        }
        sign = -sign;
      }
      const polynomial = result === ZERO ? ZERO : expandPolynomial(result);
      minors.set(columns, polynomial);
      return polynomial;
    };
    return expandMinor(0, (1 << rows.length) - 1);
  };
  const denominator = determinant();
  if (denominator === ZERO) throw new Error("Symbolic MNA matrix is singular.");
  const indices = variable === undefined ? system.variables.map((_name, index) => index) : variable === null ? [] : [variable];
  return new Map(indices.map(index => [system.variables[index], simplify(rawDiv(determinant(index), denominator))]));
}

function solveSymmetricDifferentialVoltage(system: MnaSystem, positive: number, negative: number, excitation = -1) {
  const indices = system.variables.map((_name, index) => index);
  const nodes = new Set(system.nodeVar.values());
  const pairs = indices.map(() => -1);
  const signs = indices.map(() => 1);
  const matrix = system.a;
  const signed = (value: string, sign: number) => sign === 1 ? value : neg(value);
  const compatible = (i: number, j: number, sign: number) =>
    nodes.has(i) === nodes.has(j) && matrix[i][i] === matrix[j][j]
    && system.z[i] === signed(system.z[j], excitation * sign)
    && indices.every(k => pairs[k] < 0 || (
      matrix[i][k] === signed(matrix[j][pairs[k]], sign * signs[k])
      && matrix[k][i] === signed(matrix[pairs[k]][j], sign * signs[k])
    ));
  const assign = (i: number, j: number, sign: number) => {
    pairs[i] = j; pairs[j] = i;
    signs[i] = sign; signs[j] = sign;
  };
  let budget = 500;
  const search = (): boolean => {
    const i = indices.find(index => pairs[index] < 0);
    if (i === undefined) return true;
    if (--budget < 0) return false;
    for (const j of indices) {
      if (pairs[j] >= 0) continue;
      for (const sign of nodes.has(i) ? [1] : [1, -1]) {
        if (!compatible(i, j, sign) || matrix[i][j] !== matrix[j][i]) continue;
        assign(i, j, sign);
        if (search()) return true;
        pairs[i] = -1; pairs[j] = -1;
      }
    }
    return false;
  };
  if (!compatible(positive, negative, 1) || matrix[positive][negative] !== matrix[negative][positive]) return;
  assign(positive, negative, 1);
  if (!search()) return;

  // Exact bilateral symmetry decomposes the equations into common and
  // differential solutions. Check the common system for singularity too.
  const project = (parity: number) => {
    const keep = indices.filter(i => i < pairs[i] || (i === pairs[i] && signs[i] === parity));
    const reduced = new MnaSystem([]);
    reduced.variables.push(...keep.map(i => system.variables[i]));
    reduced.a = keep.map(i => keep.map(j => j === pairs[j] ? matrix[i][j]
      : add(matrix[i][j], signed(matrix[i][pairs[j]], parity * signs[j]))));
    reduced.z = keep.map(i => parity === excitation ? system.z[i] : ZERO);
    return { reduced, keep };
  };
  const unexcited = project(-excitation).reduced;
  solveByMinors(unexcited, polynomialMatrix(unexcited), null);
  const { reduced, keep } = project(excitation);
  const representative = Math.min(positive, negative);
  const solved = solveByMinors(reduced, polynomialMatrix(reduced), keep.indexOf(representative));
  const value = solved.get(system.variables[representative])!;
  return excitation === 1 ? value : mul(representative === positive ? "2" : "-2", value);
}

function solveDifferentialVoltage(system: MnaSystem, p: string, n: string) {
  const positive = system.nodeVar.get(p);
  const negative = system.nodeVar.get(n);
  if (positive !== undefined && negative !== undefined && positive !== negative
    && system.variables.length <= MAX_EXACT_MINOR_ORDER) {
    try {
      const symmetric = solveSymmetricDifferentialVoltage(system, positive, negative);
      if (symmetric !== undefined) return symmetric;
      return solveByMinors(system, polynomialMatrix(system, { positive, negative }), positive).get(system.variables[positive])!;
    } catch {
      // Use the general solution when an exact determinant exceeds its budget.
    }
  }
  return voltageDifference(solveLinear(system), p, n);
}

function solveFractionFree(system: MnaSystem, matrix: Matrix) {
  const size = system.variables.length;
  if (!size) return new Map<string, string>();
  let previous = ONE;
  for (let pivot = 0; pivot < size - 1; pivot += 1) {
    const unitRow = matrix.findIndex((row, index) => index >= pivot && (row[pivot] === ONE || row[pivot] === "-1"));
    const pivotRow = unitRow >= 0 ? unitRow : matrix.findIndex((row, index) => index >= pivot && row[pivot] !== ZERO);
    if (pivotRow < 0) throw new Error("Symbolic MNA matrix is singular.");
    [matrix[pivot], matrix[pivotRow]] = [matrix[pivotRow], matrix[pivot]];
    const diagonal = matrix[pivot][pivot];
    for (let row = pivot + 1; row < size; row += 1) {
      const factor = matrix[row][pivot];
      for (let col = pivot + 1; col <= size; col += 1) {
        const numerator = expandPolynomial(rawSub(rawMul(diagonal, matrix[row][col]), rawMul(factor, matrix[pivot][col])));
        const entry = dividePolynomial(numerator, previous);
        if (entry === null) return undefined;
        matrix[row][col] = entry;
      }
      matrix[row][pivot] = ZERO;
    }
    previous = diagonal;
  }
  const denominator = matrix[size - 1][size - 1];
  if (denominator === ZERO) throw new Error("Symbolic MNA matrix is singular.");
  const numerators = Array.from({ length: size }, () => ZERO);
  for (let row = size - 1; row >= 0; row -= 1) {
    let value = rawMul(denominator, matrix[row][size]);
    for (let col = row + 1; col < size; col += 1) value = rawSub(value, rawMul(matrix[row][col], numerators[col]));
    const entry = dividePolynomial(expandPolynomial(value), matrix[row][row]);
    if (entry === null) return undefined;
    numerators[row] = entry;
  }
  return new Map(system.variables.map((variable, index) => [variable, simplify(rawDiv(numerators[index], denominator))]));
}

function solveGaussJordan(system: MnaSystem) {
  const n = system.variables.length;
  const m = system.a.map((row, rowIndex) => [...row, system.z[rowIndex]]);

  for (let pivot = 0; pivot < n; pivot += 1) {
    // Consume ideal source and probe constraints before dividing by circuit admittances.
    const unitRow = m.findIndex((row, index) => index >= pivot && (row[pivot] === ONE || row[pivot] === "-1"));
    let pivotRow = unitRow >= 0 ? unitRow : pivot;
    while (pivotRow < n && isZero(m[pivotRow][pivot])) pivotRow += 1;
    if (pivotRow === n) {
      throw new Error("Symbolic MNA matrix is singular.");
    }
    if (pivotRow !== pivot) {
      [m[pivot], m[pivotRow]] = [m[pivotRow], m[pivot]];
    }

    const pivotValue = m[pivot][pivot];
    for (let col = pivot; col <= n; col += 1) {
      m[pivot][col] = div(m[pivot][col], pivotValue);
    }

    for (let row = 0; row < n; row += 1) {
      if (row === pivot) continue;
      const factor = m[row][pivot];
      if (isZero(factor)) continue;
      for (let col = pivot; col <= n; col += 1) {
        m[row][col] = sub(m[row][col], mul(factor, m[pivot][col]));
      }
    }
  }

  const solution = new Map<string, string>();
  system.variables.forEach((variable, index) => solution.set(variable, simplify(m[index][n])));
  return solution;
}

function netVoltage(solution: Map<string, string>, net: string) {
  return net === "0" ? ZERO : solution.get(`V_${net}`) ?? ZERO;
}

function voltageDifference(solution: Map<string, string>, p: string, n: string) {
  return sub(netVoltage(solution, p), netVoltage(solution, n));
}

function valueOf(component: NetlistComponent) {
  const valueKey = component.def.valueKey;
  const value = valueKey
    ? component.instance.values[valueKey] ?? component.def.defaultValues?.[valueKey] ?? component.instance.ref
    : component.instance.ref;
  const numeric = parseEngineeringValue(value);
  if (numeric !== null && Number.isFinite(numeric)) return exactNumber(numeric);
  const reserved = reservedAnalysisSymbol(value);
  if (reserved) throw new Error(component.instance.ref + ': "' + reserved + '" is reserved in symbolic analysis. Use a different parameter name.');
  return value;
}

function analysisModelOf(component: NetlistComponent) {
  return resolveComponentAnalysisModel(component.instance);
}

function analysisComponents(netlist: ExtractedNetlist) {
  return netlist.components.filter((component) => analysisModelOf(component) !== "annotation");
}

function addSenseBranches(system: MnaSystem, components: NetlistComponent[]) {
  components.forEach((component) => {
    const model = analysisModelOf(component);
    if (model !== "cccs" && model !== "ccvs") return;
    system.stampVoltageSource(`${component.instance.ref}_sense`, component.pins.sp, component.pins.sn, ZERO);
  });
}

function samePort(aP: string, aN: string, bP: string, bN: string) {
  return (aP === bP && aN === bN) || (aP === bN && aN === bP);
}

function stampComponent(
  system: MnaSystem,
  component: NetlistComponent,
  options: { mode: SolveMode; sourceId?: string; removedSourceId?: string; polarity: string; drive?: string; resistanceBranches: boolean; settings?: AnalysisPortSelection["smallSignal"] }
) {
  const value = valueOf(component);
  const model = analysisModelOf(component);
  if (model === "resistor" && options.resistanceBranches) {
    system.stampImpedance(component.instance.ref, component.pins.p, component.pins.n, value);
  } else if (model === "resistor" || model === "impedance") {
    system.stampAdmittance(component.pins.p, component.pins.n, `1/(${value})`);
  }
  if (model === "capacitor") system.stampAdmittance(component.pins.p, component.pins.n, `s*(${value})`);
  if (model === "inductor") system.stampImpedance(component.instance.ref, component.pins.p, component.pins.n, mul("s", value));
  if (model === "currentSource") {
    const current = options.drive ?? (options.mode === "transfer" && options.sourceId === component.instance.id ? ONE : ZERO);
    system.stampCurrentSource(component.pins.p, component.pins.n, current);
  }
  if (model === "voltageSource") {
    if (component.instance.id === options.removedSourceId) return;
    const voltage = options.drive ?? (options.mode === "transfer" && options.sourceId === component.instance.id ? options.polarity : ZERO);
    system.stampVoltageSource(component.instance.ref, component.pins.p, component.pins.n, voltage);
  }
  if (model === "currentProbe") system.stampVoltageSource(component.instance.ref, component.pins.p, component.pins.n, ZERO);
  if (model === "differentialCurrentProbe") {
    for (const [index, [p, n]] of probeChannels(component).entries()) {
      system.stampVoltageSource("@" + component.instance.id + ":" + index, p, n, ZERO);
    }
  }
  for (const term of smallSignalTerms(component, options.settings)) {
    if (options.resistanceBranches && term.resistance) {
      system.stampImpedance("@" + component.instance.id + ":" + term.parameter, term.p, term.n, term.resistance);
    } else {
      system.stampVccs(term.p, term.n, term.cp, term.cn, term.gain);
    }
  }
  if (model === "vcvs") system.stampVcvs(component.instance.ref, component.pins.p, component.pins.n, component.pins.cp, component.pins.cn, value);
  if (model === "vccs") system.stampVccs(component.pins.p, component.pins.n, component.pins.cp, component.pins.cn, value);
  if (model === "cccs") system.stampCccs(component.pins.p, component.pins.n, `${component.instance.ref}_sense`, value);
  if (model === "ccvs") system.stampCcvs(component.instance.ref, component.pins.p, component.pins.n, `${component.instance.ref}_sense`, value);
  if (model === "opAmp") system.stampVcvs(component.instance.ref, component.pins.out, "0", component.pins.inp, component.pins.inn, value);
  if (model === "ota") system.stampVccs(component.pins.out, "0", component.pins.inp, component.pins.inn, value);
  if (model === "diffAmp") system.stampVcvs(component.instance.ref, component.pins.outp, component.pins.outn, component.pins.inp, component.pins.inn, value);
  if (model === "diffOta") system.stampVccs(component.pins.outp, component.pins.outn, component.pins.inp, component.pins.inn, value);
  if (model === "idealGm") system.stampVccs(component.pins.out, component.pins.ref, component.pins.inp, component.pins.inn, value);
}

function buildSystem(
  netlist: ExtractedNetlist, selection: AnalysisPortSelection, source: NetlistComponent | undefined, mode: SolveMode,
  testPort?: TestPort, drives?: ReadonlyMap<string, string>
) {
  const components = analysisComponents(netlist);
  const supplies = new Set(netlist.components.filter(({ instance }) => instance.type === "vdd").map(({ pins }) => pins.vdd));
  const nets = new Set([selection.inputP, selection.inputN, ...components.flatMap(component => Object.values(component.pins))]);
  for (const net of supplies) nets.add(net);
  if (mode === "transfer" && !selection.currentOutput) {
    nets.add(selection.outputP);
    nets.add(selection.outputN);
  }
  if (testPort) {
    nets.add(testPort.p);
    nets.add(testPort.n);
  }
  // Explicit resistance branches avoid multiplying reciprocal parameters in the
  // determinants. Keep the nodal form for larger mixed circuits.
  const resistanceBranches = nets.size + components.length <= MAX_EXACT_MINOR_ORDER
    || components.every(component =>
      ["ground", "resistor", "capacitor", "voltageSource", "currentSource", "currentProbe"].includes(analysisModelOf(component))
    );
  const system = new MnaSystem([...nets].filter(Boolean));
  addSenseBranches(system, components);
  components.forEach((component) => stampComponent(system, component, {
    mode,
    sourceId: source?.instance.id,
    drive: drives?.get(component.instance.id),
    removedSourceId: testPort?.branchKey === "Zin_test" && source && analysisModelOf(source) === "voltageSource"
      ? source.instance.id : undefined,
    polarity: !selection.sourceId && source?.pins.p === selection.inputN ? "-1" : ONE,
    resistanceBranches,
    settings: selection.smallSignal
  }));
  if (mode === "transfer") {
    if (!source) {
      system.stampVoltageSource("@Vin_test", selection.inputP, selection.inputN, ONE);
    }
  } else if (testPort) {
    if (testPort.branchKey === "Zout_test" && !source) {
      system.stampVoltageSource("@Vin_test", selection.inputP, selection.inputN, ZERO);
    }
    system.stampCurrentSource(testPort.n, testPort.p, ONE);
  }
  const connectivity = idealVoltageConnectivity(components);
  if (!source && (mode === "transfer" || testPort?.branchKey === "Zout_test")) {
    connectivity.join(selection.inputP, selection.inputN);
  }
  for (const supply of supplies) {
    if (supply && connectivity.join(supply, "0")) system.stampVoltageSource("@VDD_" + supply, supply, "0", ZERO);
  }
  return system;
}

function validate(
  netlist: ExtractedNetlist,
  selection: AnalysisPortSelection,
  document: SchematicDocument,
  quantity: AnalysisQuantity,
  resolution: NetResolution
) {
  const diagnostics = [...netlist.diagnostics];
  const components = analysisComponents(netlist);
  const nets = new Set(netlist.nets.keys());
  if (!nets.has("0")) diagnostics.push("No reference ground. Add a ground symbol or a net label named 0.");
  const needed = quantity === "zin" || selection.currentOutput
    ? (["inputP", "inputN"] as const) : (["inputP", "inputN", "outputP", "outputN"] as const);
  needed.forEach((key) => {
    const value = selection[key];
    if (!value || !nets.has(value)) diagnostics.push(`Missing or invalid ${key} net selection.`);
  });
  if (components.some((component) =>
    component.instance.type === "inductor" && inductorTap(component.instance) !== "none"
  )) {
    diagnostics.push("Center-tapped inductor symbolic s-domain analysis is not yet supported.");
  }
  if (activeInductorCouplings(document).length > 0) {
    diagnostics.push("Coupled-inductor symbolic s-domain analysis is not yet supported.");
  }
  components
    .filter((component) => analysisModelOf(component) === "blackBox")
    .forEach((component) => {
      diagnostics.push(`${component.instance.ref} is a black box without a symbolic analysis model.`);
    });
  components.forEach((component) => {
    const model = analysisModelOf(component);
    const parameters = smallSignalParameters(component.instance.type);
    if (parameters) {
      for (const pin of component.def.pins) {
        const net = resolution.nets.get(component.pins[pin.id]);
        if (!net || (component.pins[pin.id] !== "0" && !net.explicit && net.pins.length === 1 && !net.wireIds.length)) {
          diagnostics.push(`${component.instance.ref}.${pin.label}: small-signal terminal is floating.`);
        }
      }
      for (const [name, unit] of Object.entries(parameters)) {
        try { smallSignalValue(component.instance, selection.smallSignal, name, unit); }
        catch (error) { diagnostics.push((error as Error).message); }
      }
    }
    if ((model === "cccs" || model === "ccvs") && (!component.pins.sp || !component.pins.sn)) {
      diagnostics.push(`${component.instance.ref} needs explicit sense pins for current-controlled analysis.`);
    }
  });
  return diagnostics;
}

function sourceForSelection(components: NetlistComponent[], selection: AnalysisPortSelection) {
  return components.find(component => {
    const model = analysisModelOf(component);
    return selection.sourceId
      ? (model === "voltageSource" || model === "currentSource") && component.instance.id === selection.sourceId
      : model === "voltageSource" && samePort(component.pins.p, component.pins.n, selection.inputP, selection.inputN);
  });
}

function branchObservation(components: NetlistComponent[], output?: string) {
  if (!output) return undefined;
  const [id, terminal] = JSON.parse(output) as [string, string?];
  const component = components.find(entry => entry.instance.id === id);
  if (!component) throw new Error("Select a valid output current branch.");
  const model = analysisModelOf(component);
  if (terminal && (model === "mosfet" || model === "bjt") && component.def.pins.some(pin => pin.id === terminal)) {
    return { component, terminal };
  }
  if (!terminal && BRANCH_CURRENT_MODELS.includes(model)) {
    return { component, terminal: undefined };
  }
  throw new Error("Select a valid output current branch.");
}

function branchCurrent(observation: NonNullable<ReturnType<typeof branchObservation>>, solution: Map<string, string>, sourceId: string | undefined, settings: AnalysisPortSelection["smallSignal"]) {
  const { component, terminal } = observation;
  const { pins, instance } = component;
  if (terminal) {
    // Keep terminal currents distinct even when two physical terminals are shorted.
    const pinIdentities = Object.fromEntries(component.def.pins.map(pin => [pin.id, pin.id]));
    const terms = smallSignalTerms({ ...component, pins: pinIdentities }, settings);
    return terms.reduce((current, term) => {
      const sign = term.p === terminal ? ONE : term.n === terminal ? "-1" : ZERO;
      if (sign === ZERO) return current;
      const controllingVoltage = voltageDifference(solution, pins[term.cp], pins[term.cn]);
      return add(current, mul(sign, mul(term.gain, controllingVoltage)));
    }, ZERO);
  }
  const model = analysisModelOf(component);
  const value = valueOf(component);
  const across = () => voltageDifference(solution, pins.p, pins.n);
  if (model === "resistor" || model === "impedance") {
    return solution.get("I_" + instance.ref) ?? div(across(), value);
  }
  if (model === "capacitor") return mul(across(), mul("s", value));
  if (model === "currentSource") return instance.id === sourceId ? ONE : ZERO;
  if (model === "vccs") return mul(value, voltageDifference(solution, pins.cp, pins.cn));
  if (model === "cccs") return mul(value, solution.get("I_" + instance.ref + "_sense") ?? ZERO);
  return solution.get("I_" + instance.ref) ?? ZERO;
}

function idealVoltageConnectivity(components: NetlistComponent[]) {
  const parents = new Map<string, string>();
  const root = (net: string): string => {
    while (parents.has(net)) net = parents.get(net)!;
    return net;
  };
  const join = (p: string, n: string) => {
    const first = root(p);
    const second = root(n);
    if (first === second) return false;
    parents.set(first, second);
    return true;
  };
  const connected = (p: string, n: string) => root(p) === root(n);
  const branches = components.filter(component =>
    ["voltageSource", "currentProbe", "differentialCurrentProbe"].includes(analysisModelOf(component)));
  for (const branch of branches) {
    if (probeChannels(branch).some(([p, n]) => !join(p, n))) return { join, connected, invalid: branch };
  }
  return { join, connected, invalid: undefined };
}

function probeChannels({ instance, pins }: NetlistComponent): Array<[string, string]> {
  return instance.type === "diffIProbe" ? [[pins.pPlus, pins.nPlus], [pins.pMinus, pins.nMinus]] : [[pins.p, pins.n]];
}

function shapedTransfer(expression: string, label: string, unit: AnalysisResult["transferUnit"]): AnalysisResult {
  const summary = summarizeTransfer(expression, toTeX);
  return {
    ok: true, diagnostics: [], transferUnit: unit, transferLabel: label, transferSummary: summary,
    transferExpression: summary?.expression ?? expression, transferTex: summary?.compactTex ?? toTeX(expression)
  };
}

export function analyzeDifferential(document: SchematicDocument, ports: AnalysisPortSelection): AnalysisResult {
  try {
    const { outputP, outputN, differentialInput } = ports;
    const resolution = resolveSchematicNets(document);
    const netlist = extractNetlist(document, resolution);
    let { inputP, inputN } = ports;
    let sourceIds: [string, string] | undefined;
    let sourceReference: string | undefined;
    let reflectionPorts: Array<[string, string]>;
    if (differentialInput) {
      const { positiveId, negativeId, kind } = differentialInput;
      const active = analysisComponents(netlist);
      const find = (id: string) => active.find(component => component.instance.id === id && analysisModelOf(component) === kind);
      const positive = find(positiveId);
      const negative = find(negativeId);
      if (!positive || !negative || positiveId === negativeId) {
        return { ok: false, diagnostics: ["Choose two distinct independent sources of the selected type."] };
      }
      if ([positive, negative].some(({ pins }) => !pins.p || !pins.n || pins.p === pins.n)) {
        return { ok: false, diagnostics: ["Each differential input source must connect two distinct nets."] };
      }
      // Voltage is V(p)-V(n). Positive branch current flows from p to n,
      // so n is the signal terminal for a source injecting into a port.
      const [signal, reference] = kind === "voltageSource" ? ["p", "n"] : ["n", "p"];
      inputP = positive.pins[signal];
      inputN = negative.pins[signal];
      sourceReference = positive.pins[reference];
      if (inputP === inputN || sourceReference !== negative.pins[reference]) {
        return { ok: false, diagnostics: [kind === "voltageSource"
          ? "Connect the voltage sources' n terminals to the same reference and their p terminals to distinct inputs."
          : "Connect the current sources' p terminals to the same reference and their n terminals to distinct inputs."] };
      }
      sourceIds = [positiveId, negativeId];
      reflectionPorts = [[inputP, inputN]];
    } else {
      if (!inputP || !inputN || inputP === inputN || inputP === "0" || inputN === "0") {
        return { ok: false, diagnostics: ["Choose two distinct non-ground nets for each differential port."] };
      }
      reflectionPorts = [[inputP, inputN]];
    }
    if (!outputP || !outputN || outputP === outputN || outputP === "0" || outputN === "0") {
      return { ok: false, diagnostics: ["Choose two distinct non-ground nets for each differential port."] };
    }
    const inputs = new Set([inputP, inputN]);
    const onInputPort = ({ instance, pins }: NetlistComponent) =>
      resolveComponentAnalysisModel(instance) === "voltageSource"
      && (inputs.has(pins.p) || inputs.has(pins.n))
      && [pins.p, pins.n].every(net => inputs.has(net) || net === "0");
    const circuit = sourceIds ? netlist : { ...netlist, components: netlist.components.filter(component => !onInputPort(component)) };
    const grounded = new Set(["0", ...circuit.components.flatMap(({ instance, pins }) =>
      instance.type === "vdd" && pins.vdd ? [pins.vdd] : [])]);
    const pairs = matchDifferentialCircuit(
      circuit.components.filter(({ instance }) => !sourceIds?.includes(instance.id)),
      [...reflectionPorts, [outputP, outputN]], grounded
    );
    const diagnostics: string[] = [];
    let smallSignal = ports.smallSignal;
    if (pairs) {
      const matched = matchDefaultSmallSignal(pairs, smallSignal, valueOf);
      smallSignal = matched.smallSignal;
      if (matched.assumed.length) diagnostics.push("Matched unspecified transistor parameters: " + matched.assumed.join(", "));
      if (matched.mismatched.length) diagnostics.push("Differential parameter mismatch: " + matched.mismatched.join(", "));
    } else diagnostics.push("Differential symmetry was not verified for the selected ports.");
    const config = { inputP, inputN, outputP, outputN, smallSignal };
    const validation = validate(circuit, config, document, "transfer", resolution);
    if (validation.length) return { ok: false, diagnostics: validation };
    const connectivity = idealVoltageConnectivity(analysisComponents(circuit));
    if (connectivity.invalid) {
      return { ok: false, diagnostics: [connectivity.invalid.instance.ref + ": shorted or redundant ideal voltage branch."] };
    }
    for (const net of grounded) if (net !== "0") connectivity.join(net, "0");
    if (differentialInput?.kind === "currentSource" && sourceReference
      && (connectivity.connected(inputP, sourceReference) || connectivity.connected(inputN, sourceReference)
        || connectivity.connected(inputP, inputN))) {
      return { ok: false, diagnostics: ["An ideal voltage branch shorts a differential current input."] };
    }
    if (!sourceIds && (!connectivity.join(inputP, "0") || !connectivity.join(inputN, "0"))) {
      return { ok: false, diagnostics: ["An ideal voltage branch conflicts with the two reference-grounded inputs."] };
    }

    let commonToDifferential: string | undefined;
    function measure(common: boolean) {
      try {
        const positiveDrive = common ? ONE : "1/2";
        const negativeDrive = common ? ONE : "-1/2";
        const drives = sourceIds ? new Map([[sourceIds[0], positiveDrive], [sourceIds[1], negativeDrive]]) : undefined;
        const system = buildSystem(circuit, config, undefined, "impedance", undefined, drives);
        if (!drives) {
          system.stampVoltageSource("@mode:P", inputP, "0", positiveDrive);
          system.stampVoltageSource("@mode:N", inputN, "0", negativeDrive);
        }
        let expression: string | undefined;
        const plus = system.nodeVar.get(outputP);
        const minus = system.nodeVar.get(outputN);
        if (common && plus !== undefined && minus !== undefined && system.variables.length <= MAX_EXACT_MINOR_ORDER) {
          try {
            expression = solveSymmetricDifferentialVoltage(system, plus, minus, 1);
          } catch {
            // The general solution also supplies both output observations.
          }
          if (expression !== undefined) commonToDifferential = ZERO;
        }
        if (expression === undefined) {
          if (common) {
            const solution = solveLinear(system);
            expression = div(add(netVoltage(solution, outputP), netVoltage(solution, outputN)), "2");
            commonToDifferential = voltageDifference(solution, outputP, outputN);
          } else expression = solveDifferentialVoltage(system, outputP, outputN);
        }
        if (expression === undefined) throw new Error("Symbolic analysis failed.");
        const current = differentialInput?.kind === "currentSource";
        const mode = common ? "cm" : "d";
        return shapedTransfer(expression, "Vout," + mode + " / " + (current ? "Iin," : "Vin,") + mode, current ? "V/A" : "V/V");
      } catch (error) {
        return { ok: false, diagnostics: [error instanceof Error ? error.message : String(error)] };
      }
    }
    const differential = measure(false);
    const common = measure(true);
    const cmrr = differential.transferExpression !== undefined && common.ok && commonToDifferential !== undefined
      ? differentialRejection(differential.transferExpression, commonToDifferential) : undefined;
    const ok = differential.ok || common.ok;
    if (!ok) diagnostics.push(...new Set([...differential.diagnostics, ...common.diagnostics]));
    return { ok, diagnostics, differentialResults: { differential, common }, cmrr };
  } catch (error) {
    return { ok: false, diagnostics: [error instanceof Error ? error.message : String(error)] };
  }
}

function differentialRejection(differential: string, commonToDifferential: string): AnalysisResult["cmrr"] {
  try {
    if (commonToDifferential === ZERO || exactRationalPolynomial(commonToDifferential).numerator === ZERO) {
      return { status: differential === ZERO || exactRationalPolynomial(differential).numerator === ZERO ? "undefined" : "infinite" };
    }
    const ratio = rawDiv(differential, commonToDifferential);
    const summary = summarizeTransfer(ratio, toTeX);
    return { status: "finite", expression: summary?.expression ?? ratio, tex: summary?.compactTex ?? toTeX(ratio) };
  } catch (error) {
    return { status: "unavailable", diagnostic: error instanceof Error ? error.message : String(error) };
  }
}

export function analyzeProbeLoop(document: SchematicDocument, selection: ProbeLoopSelection): AnalysisResult {
  try {
    const resolution = resolveSchematicNets(document);
    const netlist = extractNetlist(document, resolution);
    const probe = netlist.components.find(({ instance }) =>
      instance.id === selection.probeId && (instance.type === "iprobe" || instance.type === "diffIProbe"));
    if (!probe) return { ok: false, diagnostics: ["Select a current probe for loop analysis."] };
    const channels = probeChannels(probe);
    const ports = channels.flat();
    const fail = (message: string) => ({ ok: false, diagnostics: [message], targets: [probe.instance.id] });
    if (ports.some(net => !net || net === "0") || new Set(ports).size !== ports.length) {
      return fail("The probe terminals must be on distinct, non-ground nets. Check for wires bypassing the probe.");
    }
    if (ports.some(name => resolution.nets.get(name)?.pins.length === 1)) {
      return fail("Every probe terminal must connect to the loop circuit.");
    }
    const opened = { ...netlist, components: netlist.components.filter(({ instance }) => instance.id !== selection.probeId) };
    const [p, n] = channels[0];
    const config = { inputP: p, inputN: n, outputP: p, outputN: n, smallSignal: selection.smallSignal };
    const diagnostics = validate(opened, config, document, "transfer", resolution);
    if (diagnostics.length) return { ok: false, diagnostics };
    const connectivity = idealVoltageConnectivity(analysisComponents(opened));
    if (connectivity.invalid) return fail("The loop circuit contains redundant ideal voltage branches.");
    for (const { instance, pins } of opened.components) {
      if (instance.type === "vdd" && pins.vdd) connectivity.join(pins.vdd, "0");
    }
    if (ports.some(net => !connectivity.join(net, "0"))) {
      return fail("An ideal voltage branch bypasses the loop cut or fixes a probe terminal voltage.");
    }

    const paired = channels.length === 2;
    const common = selection.excitation === "common";
    const measure = (drivenSide: number) => {
      const system = buildSystem(opened, config, undefined, "impedance");
      const keys = channels.map((channel, index) => channel.map((net, side) => {
        const key = "@loop:" + index + ":" + side;
        const test = side !== drivenSide ? ZERO : !paired || common ? ONE : index === 0 ? "1/2" : "-1/2";
        system.stampVoltageSource(key, net, "0", test);
        return "I_" + key;
      }));
      const solution = solveLinear(system);
      const outward = (side: number, cm: boolean) => paired
        ? (cm ? add : sub)(solution.get(keys[0][side])!, solution.get(keys[1][side])!)
        : solution.get(keys[0][side])!;
      return { currents: [outward(0, common), outward(1, common)],
        coupled: paired && [0, 1].some(side => exactRationalPolynomial(outward(side, !common)).numerator !== ZERO) };
    };
    // Two independent voltage clamps give the columns of the cut's Y matrix.
    // The clamp currents point out of the circuit; their common sign cancels.
    const left = measure(0);
    const right = measure(1);
    const diagonal = add(left.currents[0], right.currents[1]);
    if (exactRationalPolynomial(diagonal).numerator === ZERO) return fail("The loop return-ratio denominator is zero.");
    const result = shapedTransfer(div(add(left.currents[1], right.currents[0]), diagonal), probe.instance.ref, "A/A");
    result.loopMode = paired ? selection.excitation : "single";
    if (left.coupled || right.coupled) {
      result.diagnostics.push("The loop has differential/common-mode coupling. This result is a modal projection.");
    }
    return result;
  } catch (error) {
    return { ok: false, diagnostics: [error instanceof Error ? error.message : String(error)] };
  }
}

function shortedVoltageBranches(components: NetlistComponent[], source: NetlistComponent | undefined, selection: AnalysisPortSelection) {
  const { join, invalid } = idealVoltageConnectivity(components);
  if (invalid) return { message: invalid.instance.ref + ": shorted or redundant ideal voltage branch.", id: invalid.instance.id };
  if (!source && !join(selection.inputP, selection.inputN)) return { message: "The test voltage input is shorted by a wire or ideal voltage branch." };
}

export function analyzeClosedLoop(document: SchematicDocument, cut: ClosedLoopSelection): AnalysisResult {
  try {
    const resolution = resolveSchematicNets(document);
    const netlist = extractNetlist(document, resolution);
    const components = analysisComponents(netlist);
    const ids = [cut.forwardProbeId, cut.returnProbeId];
    const probes = ids.map(id => components.find(component => component.instance.id === id && analysisModelOf(component) === "currentProbe"));
    if (ids[0] === ids[1] || !probes.every(probe => probe !== undefined)) {
      return { ok: false, diagnostics: ["Select two distinct current probes for the loop cut."] };
    }
    const node = cut.injectionNet;
    const sides = probes.map(({ pins }) => pins.p === node ? pins.n : pins.n === node ? pins.p : undefined);
    if (!node || node === "0" || sides.some(side => !side || side === node) || sides[0] === sides[1]) {
      return { ok: false, diagnostics: ["The loop probes must connect the injection node to two distinct, unshorted sides."], targets: ids };
    }
    const bypass = netlist.components.filter(({ instance, pins }) =>
      !ids.includes(instance.id) && Object.values(pins).includes(node)
      && (resolveComponentAnalysisModel(instance) !== "annotation" || instance.type === "vdd"));
    if (bypass.length) return {
      ok: false, diagnostics: ["The injection node has branches outside the two selected probes."],
      targets: bypass.map(({ instance }) => instance.id)
    };
    const { invalid } = idealVoltageConnectivity(components);
    if (invalid) return {
      ok: false, diagnostics: [invalid.instance.ref + ": shorted or redundant ideal voltage branch at this cut."],
      targets: [invalid.instance.id]
    };
    const selection = { inputP: node, inputN: "0", outputP: node, outputN: "0", smallSignal: cut.smallSignal };
    const diagnostics = validate(netlist, selection, document, "transfer", resolution);
    if (diagnostics.length) return { ok: false, diagnostics };
    const system = buildSystem(netlist, selection, undefined, "impedance", { p: node, n: "0", branchKey: "LoopInjection" });
    const solution = solveLinear(system);
    const [ix, iy] = probes.map(({ instance, pins }) => {
      const current = solution.get("I_" + instance.ref)!;
      return pins.p === node ? current : neg(current);
    });
    const loopCurrents = { ix, iy };
    if (exactRationalPolynomial(sub(add(ix, iy), ONE)).numerator !== ZERO) {
      return { ok: false, diagnostics: ["The measured loop-cut currents do not sum to the injected current."], loopCurrents, targets: ids };
    }
    if (exactRationalPolynomial(ix).numerator === ZERO) {
      return { ok: false, diagnostics: ["Loop gain is undefined because the forward current ix is zero."], loopCurrents, targets: ids };
    }
    const transfer = div(iy, ix);
    const summary = summarizeTransfer(transfer, toTeX);
    return {
      ok: true, diagnostics: [], loopCurrents, equations: system.variables,
      transferLabel: "T(s) = iy / ix", transferUnit: "A/A", transferSummary: summary,
      transferExpression: summary?.expression ?? transfer, transferTex: summary?.compactTex ?? toTeX(transfer)
    };
  } catch (error) {
    return { ok: false, diagnostics: [error instanceof Error ? error.message : String(error)] };
  }
}

export function analyzeSchematic(document: SchematicDocument, requested: AnalysisPortSelection, quantity: AnalysisQuantity = "all"): AnalysisResult {
  try {
    const resolution = resolveSchematicNets(document);
    const netlist = extractNetlist(document, resolution);
    const components = analysisComponents(netlist);
    const source = sourceForSelection(components, requested);
    const selection = source && requested.sourceId
      ? { ...requested, inputP: source.pins.p, inputN: source.pins.n }
      : requested;
    const current = branchObservation(components, selection.currentOutput);
    const diagnostics = validate(netlist, selection, document, quantity, resolution);
    if (requested.sourceId && !source) diagnostics.push("Select a valid independent voltage or current source.");
    if (diagnostics.length > 0) return { ok: false, diagnostics };
    const invalid = shortedVoltageBranches(components, source, selection);
    if (invalid) return { ok: false, diagnostics: [invalid.message], targets: invalid.id ? [invalid.id] : undefined };

    const result: AnalysisResult = { ok: true, diagnostics: [] };
    if (quantity === "transfer" || quantity === "all") {
      const system = buildSystem(netlist, selection, source, "transfer");
      const transfer: string = simplifyOutput(current
        ? branchCurrent(current, solveLinear(system), source?.instance.id, selection.smallSignal)
        : solveDifferentialVoltage(system, selection.outputP, selection.outputN));
      result.transferExpression = transfer;
      result.equations = system.variables;
      const inputIsCurrent = source && analysisModelOf(source) === "currentSource";
      result.transferUnit = current ? (inputIsCurrent ? "A/A" : "A/V") : (inputIsCurrent ? "V/A" : "V/V");
      const inputLabel = selection.sourceId && source
        ? (inputIsCurrent ? "I(" : "V(") + source.instance.ref + ")"
        : "V(" + selection.inputP + ", " + selection.inputN + ")";
      const outputLabel = current
        ? "I(" + current.component.instance.ref + (current.terminal ? "." + current.terminal.toUpperCase() : ", p→n") + ")"
        : "V(" + selection.outputP + ", " + selection.outputN + ")";
      result.transferLabel = outputLabel + " / " + inputLabel;
      const structured = summarizeTransfer(transfer, toTeX);
      if (structured) {
        result.transferSummary = structured;
        result.transferExpression = structured.expression;
      }
      result.transferTex = structured?.compactTex ?? toTeX(transfer);
      result.modelNotes = components.flatMap(({ instance, def }) => {
        const parameters = smallSignalParameters(instance.type);
        if (!parameters) return [];
        const fields = Object.keys(parameters).filter(name => smallSignalSetting(instance, selection.smallSignal, name) !== "off");
        const threePin = "gmb" in parameters && !def.pins.some(pin => pin.id === "b");
        const mapped = threePin ? fields.filter(name => name !== "gmb" && name !== "Csb").map(name =>
          name === "Cgb" ? "Cgb→Cgs" : name === "Cdb" ? "Cdb→Cds" : name) : fields;
        return [instance.ref + (threePin ? " (B=S)" : "") + " · " + mapped.join(", ")];
      });
    }

    const computeImpedance = (p: string, n: string, branchKey: string) => {
      if (p === n) return ZERO;
      const system = buildSystem(netlist, selection, source, "impedance", { p, n, branchKey });
      if ([p, n].some(net => {
        const index = system.nodeVar.get(net);
        return index !== undefined && system.a[index].every(value => value === ZERO);
      })) return "Infinity";
      return simplifyOutput(voltageDifference(solveLinear(system), p, n));
    };
    if (quantity === "zin" || quantity === "all") {
      try {
        const impedance: string = computeImpedance(selection.inputP, selection.inputN, "Zin_test");
        result.inputImpedanceExpression = impedance;
        result.inputImpedanceTex = impedanceTex(impedance);
      } catch (error) {
        result.diagnostics.push("Zin · " + (error instanceof Error ? error.message : String(error)));
      }
    }
    if (!current && (quantity === "zout" || quantity === "all")) {
      try {
        const impedance: string = computeImpedance(selection.outputP, selection.outputN, "Zout_test");
        result.outputImpedanceExpression = impedance;
        result.outputImpedanceTex = impedanceTex(impedance);
      } catch (error) {
        result.diagnostics.push("Zout · " + (error instanceof Error ? error.message : String(error)));
      }
    }
    if (quantity === "zin") result.ok = result.inputImpedanceTex !== undefined;
    if (quantity === "zout") result.ok = result.outputImpedanceTex !== undefined;
    return result;
  } catch (error) {
    return { ok: false, diagnostics: [error instanceof Error ? error.message : "Symbolic analysis failed."] };
  }
}

function impedanceTex(expression: string) {
  return expression === "Infinity" ? "\\infty" : toTeX(expression);
}
