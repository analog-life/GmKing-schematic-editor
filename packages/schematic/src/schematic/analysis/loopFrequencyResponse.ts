import nerdamer from "nerdamer/all";
import type { AnalysisTransferSummary, LoopSweep } from "../types";
import { validateLoopSweepRange, type LoopSweepOptions } from "./loopSweepOptions";

function numericCoefficients(terms: string[], parameters: Record<string, number>) {
  return terms.map(term => {
    const value = nerdamer(term, parameters);
    if (value.variables().length) throw new Error("Supply numeric values for " + value.variables().join(", ") + ".");
    const number = Number(value.evaluate().text());
    if (!Number.isFinite(number)) throw new Error("A loop coefficient is not finite.");
    return number;
  });
}

function evaluateAtImaginaryAxis(coefficients: number[], omega: number) {
  let real = 0;
  let imaginary = 0;
  for (let index = coefficients.length - 1; index >= 0; index -= 1) {
    const nextReal = coefficients[index] - omega * imaginary;
    imaginary = omega * real;
    real = nextReal;
  }
  return { real, imaginary };
}

function unwrap(phase: number, reference: number) {
  return phase + 360 * Math.round((reference - phase) / 360);
}

export function sweepLoopResponse(summary: AnalysisTransferSummary, options: LoopSweepOptions): LoopSweep {
  const { startHz, stopHz, parameters } = options;
  const points = options.points ?? 512;
  validateLoopSweepRange(options);
  const numerator = numericCoefficients(summary.numerator.coefficients, parameters);
  const denominator = numericCoefficients(summary.denominator.coefficients, parameters);
  const at = (frequencyHz: number, reference = 0) => {
    const omega = 2 * Math.PI * frequencyHz;
    const n = evaluateAtImaginaryAxis(numerator, omega);
    const d = evaluateAtImaginaryAxis(denominator, omega);
    const gainDb = 20 * (Math.log10(Math.hypot(n.real, n.imaginary)) - Math.log10(Math.hypot(d.real, d.imaginary)));
    const phaseDeg = unwrap((Math.atan2(n.imaginary, n.real) - Math.atan2(d.imaginary, d.real)) * 180 / Math.PI, reference);
    return Number.isFinite(gainDb) && Number.isFinite(phaseDeg) ? { frequencyHz, gainDb, phaseDeg } : null;
  };
  type Sample = NonNullable<ReturnType<typeof at>>;
  const refine = (left: Sample, right: Sample, field: "gainDb" | "phaseDeg", target: number) => {
    for (let step = 0; step < 30; step += 1) {
      const frequency = Math.exp((Math.log(left.frequencyHz) + Math.log(right.frequencyHz)) / 2);
      const middle = at(frequency, (left.phaseDeg + right.phaseDeg) / 2);
      if (!middle) return null;
      if (Math.abs(middle[field] - target) < 1e-8) return middle;
      if ((middle[field] < target) === (left[field] < target)) left = middle;
      else right = middle;
    }
    return right;
  };

  const result: LoopSweep = { startHz, stopHz, samples: [], unityCrossings: [], phaseCrossings: [], diagnostics: [] };
  const start = Math.log(startHz);
  const width = Math.log(stopHz) - start;
  const crosses = (left: number, right: number, level: number) =>
    (left < level && right >= level) || (left > level && right <= level);
  let previous: Sample | null = null;
  for (let index = 0; index < points; index += 1) {
    const sample = at(Math.exp(start + width * index / (points - 1)), previous?.phaseDeg);
    result.samples.push(sample);
    if (previous && sample) {
      if (crosses(previous.gainDb, sample.gainDb, 0)) {
        const crossing = refine(previous, sample, "gainDb", 0);
        if (crossing) result.unityCrossings.push({
          frequencyHz: crossing.frequencyHz, phaseMarginDeg: 180 + crossing.phaseDeg
        });
      }
      const minPhase = Math.min(previous.phaseDeg, sample.phaseDeg);
      const maxPhase = Math.max(previous.phaseDeg, sample.phaseDeg);
      for (let level = 180 + 360 * Math.ceil((minPhase - 180) / 360); level <= maxPhase; level += 360) {
        if (!crosses(previous.phaseDeg, sample.phaseDeg, level)) continue;
        const crossing = refine(previous, sample, "phaseDeg", level);
        if (crossing) result.phaseCrossings.push({ frequencyHz: crossing.frequencyHz, gainMarginDb: -crossing.gainDb });
      }
    }
    previous = sample;
  }
  if (result.samples.some(sample => !sample)) result.diagnostics.push("Some frequencies have zero or undefined loop magnitude.");
  if (!result.unityCrossings.length) result.diagnostics.push("No 0 dB crossing found in the sweep range.");
  if (!result.phaseCrossings.length) result.diagnostics.push("No negative-real-axis phase crossing found in the sweep range.");
  if (result.unityCrossings.length > 1 || result.phaseCrossings.length > 1) result.diagnostics.push("Multiple loop crossings found.");
  return result;
}
