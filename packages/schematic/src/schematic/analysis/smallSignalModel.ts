import { parseEngineeringValue } from "../../shared/engineeringUnits";
import type { AnalysisPortSelection, ComponentInstance, NetlistComponent } from "../types";
import { reservedAnalysisSymbol } from "./analysisSymbols";

export const MOS_SMALL_SIGNAL = { gm: "S", ro: "Ω", gmb: "S", Cgs: "F", Cgd: "F", Cgb: "F", Cdb: "F", Csb: "F" };
export const BJT_SMALL_SIGNAL = { gm: "S", rpi: "Ω", ro: "Ω", Cpi: "F", Cmu: "F" };

export function smallSignalParameterTex(name: string, ref: string) {
  const device = ref.replace(/[^a-zA-Z0-9]/g, "\\_");
  const index = name === "rpi" ? "\\pi" : name === "Cpi" ? "\\pi" : name === "Cmu" ? "\\mu" : name.slice(1);
  return name[0] + "_{" + index + "," + device + "}";
}

export function smallSignalParameters(type: ComponentInstance["type"]): Record<string, string> | undefined {
  if (type === "nmos" || type === "pmos") return MOS_SMALL_SIGNAL;
  if (type === "npn" || type === "pnp") return BJT_SMALL_SIGNAL;
}

export function smallSignalSetting(device: ComponentInstance, settings: AnalysisPortSelection["smallSignal"], name: string) {
  return settings?.[device.id]?.[name] ?? (["gm", "ro", "rpi"].includes(name) ? "" : "off");
}

export function exactNumber(value: number) {
  const [mantissa, exponent = "0"] = String(value).split("e");
  const [whole, fractional = ""] = mantissa.split(".");
  const power = Number(exponent) - fractional.length;
  const digits = BigInt(whole + fractional);
  return power >= 0 ? String(digits * 10n ** BigInt(power)) : String(digits) + "/" + String(10n ** BigInt(-power));
}

export function smallSignalValue(device: ComponentInstance, settings: AnalysisPortSelection["smallSignal"], name: string, unit: string) {
  const raw = smallSignalSetting(device, settings, name).trim();
  if (raw === "off" && name !== "gm" && name !== "rpi") return null;
  if (!raw) return name + "_" + device.ref.replace(/[^a-zA-Z0-9]/g, "_");
  const value = parseEngineeringValue(raw.replace(/Ω$/, ""), { baseUnit: unit });
  if (value !== null && Number.isFinite(value) && (value > 0 || (value === 0 && unit !== "Ω"))) return exactNumber(value);
  if (value === null && /^[a-zA-Z][a-zA-Z0-9_]*$/.test(raw) && !/^(off|s)$/i.test(raw) && !reservedAnalysisSymbol(raw)) return raw;
  throw new Error(device.ref + "." + name + ": use a valid small-signal value or symbol.");
}

// Current flows from p to n and is controlled by V(cp) − V(cn).
export interface SmallSignalTerm { parameter: string; p: string; n: string; cp: string; cn: string; gain: string; resistance?: string }

export function smallSignalTerms(component: NetlistComponent, settings: AnalysisPortSelection["smallSignal"]): SmallSignalTerm[] {
  const { instance, pins } = component;
  const parameters = smallSignalParameters(instance.type);
  if (!parameters) return [];
  const terms: SmallSignalTerm[] = [];
  const add = (name: string, p: string, n: string, cp = p, cn = n) => {
    if (p === n || cp === cn) return;
    const unit = parameters[name];
    const value = smallSignalValue(instance, settings, name, unit);
    if (value === null) return;
    const gain = unit === "Ω" ? "1/(" + value + ")" : unit === "F" ? "s*(" + value + ")" : value;
    terms.push({ parameter: name, p, n, cp, cn, gain, resistance: unit === "Ω" ? value : undefined });
  };
  if ("gmb" in parameters) {
    const { d, g, s } = pins;
    const b = component.def.pins.some(pin => pin.id === "b") ? pins.b : s;
    add("gm", d, s, g, s);
    add("ro", d, s);
    add("gmb", d, s, b, s);
    add("Cgs", g, s);
    add("Cgd", g, d);
    add("Cgb", g, b);
    add("Cdb", d, b);
    add("Csb", s, b);
  } else {
    const { c, b, e } = pins;
    add("gm", c, e, b, e);
    add("ro", c, e);
    add("rpi", b, e);
    add("Cpi", b, e);
    add("Cmu", b, c);
  }
  return terms;
}
