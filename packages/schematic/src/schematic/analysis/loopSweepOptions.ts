import { parseEngineeringValue } from "../../shared/engineeringUnits";
import { reservedAnalysisSymbol } from "./analysisSymbols";

export interface LoopSweepOptions {
  startHz: number;
  stopHz: number;
  points?: number;
  parameters: Record<string, number>;
}

export function validateLoopSweepRange({ startHz, stopHz, points = 512 }: LoopSweepOptions) {
  if (!Number.isFinite(startHz) || !Number.isFinite(stopHz) || startHz <= 0 || stopHz <= startHz) {
    throw new Error("Choose a valid positive loop sweep range.");
  }
  if (!Number.isInteger(points) || points < 2 || points > 8192) {
    throw new Error("Enter a loop sweep point count between 2 and 8192.");
  }
}

export function parseLoopSweepOptions(start: string, stop: string, points: string, assignments: string): LoopSweepOptions {
  const options = {
    startHz: parseEngineeringValue(start, { baseUnit: "Hz" }) ?? NaN,
    stopHz: parseEngineeringValue(stop, { baseUnit: "Hz" }) ?? NaN,
    points: points.trim() ? Number(points) : undefined,
    parameters: {} as Record<string, number>
  };
  validateLoopSweepRange(options);
  for (const entry of assignments.split(/[\r\n,]+/).map(line => line.trim()).filter(Boolean)) {
    const match = /^([a-zA-Z][a-zA-Z0-9_]*)\s*=\s*(.+)$/.exec(entry);
    const name = match?.[1];
    const value = parseEngineeringValue(match?.[2]);
    if (!name || name === "s" || reservedAnalysisSymbol(name) || value === null || !Number.isFinite(value)) {
      throw new Error("Invalid loop sweep parameter: " + entry + ". Use NAME=value in SI units.");
    }
    if (Object.hasOwn(options.parameters, name)) throw new Error("Duplicate loop sweep parameter: " + name + ".");
    options.parameters[name] = value;
  }
  return options;
}
