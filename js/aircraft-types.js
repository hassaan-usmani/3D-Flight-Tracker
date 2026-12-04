/**
 * aircraft-types.js - which 3D model represents which aircraft.
 *
 * FlightRadar24 gives every aircraft an ICAO type designator ("A320",
 * "B38M", "E75L", ...). The models folder only contains ~40 different
 * aircraft, so this file decides, for every designator, which model file to
 * show:
 *
 *   1. a model with exactly that name (a320.glb for "A320"),
 *   2. otherwise the closest relative from `TYPE_TO_MODEL` below
 *      (e.g. "A20N" -> a320, "B77W" -> b773, "E75L" -> e170),
 *   3. otherwise `CONFIG.defaultModel` (and, if even that file is missing,
 *      the first model that exists).
 *
 * Adding a model: drop the file in models/, run `npm run convert-models`,
 * and (optionally) list the type designators it should represent below.
 */

import { CONFIG } from "./config.js";

/**
 * Designator -> model key. Keys on the right must match a file name in
 * models/ (without extension); unknown keys are ignored at runtime.
 * Grouped by family to keep the table readable.
 */
export const TYPE_TO_MODEL = {
  // ---- Airbus narrow-body ----
  A318: "a318", A319: "a319", A19N: "a319",
  A320: "a320", A20N: "a320",
  A321: "a321", A21N: "a321",

  // ---- Airbus wide-body ----
  A306: "a332", A30B: "a332", A310: "a332",
  A332: "a332", A338: "a332", A339: "a333",
  A333: "a333",
  A342: "a343", A343: "a343", A345: "a346", A346: "a346",
  A359: "a359", A35K: "a359",
  A388: "a380", A380: "a380",
  A3ST: "beluga", A337: "beluga",           // Beluga / BelugaXL
  A124: "an225", A225: "an225",             // Antonov An-124 / An-225

  // ---- Boeing 737 ----
  B731: "b737", B732: "b737", B733: "b737", B734: "b737", B735: "b736",
  B736: "b736", B737: "b737", B738: "b738", B739: "b739",
  B37M: "b737", B38M: "b738", B39M: "b739", B3XM: "b739",

  // ---- Boeing others ----
  B752: "b752", B753: "b753",
  B762: "b762", B763: "b763", B764: "b764", B76F: "b763",
  B772: "b772", B77L: "b772", B773: "b773", B77W: "b773",
  B744: "b744", B74D: "b744", B74F: "b744", B74R: "b744", B74S: "b744",
  BLCF: "b744",                              // Dreamlifter
  B748: "b748",
  B788: "b788", B789: "b789", B78X: "b789",
  B712: "b736", MD80: "b737", MD81: "b737", MD82: "b737", MD83: "b737",
  MD87: "b737", MD88: "b737", MD90: "b737", DC93: "b736", DC94: "b736",

  // ---- Regional jets ----
  B461: "bae146", B462: "bae146", B463: "bae146",
  RJ70: "bae146", RJ85: "bae146", RJ1H: "bae146", B146: "bae146",
  CRJ1: "crj700", CRJ2: "crj700", CRJ7: "crj700", CRJ9: "crj900", CRJX: "crj900",
  E135: "crj700", E145: "crj700", E45X: "crj700",
  E170: "e170", E75L: "e170", E75S: "e170", E175: "e170",
  E190: "e190", E195: "e190", E290: "e190", E295: "e190", E19L: "e190",
  BCS1: "cs100", A221: "cs100", BCS3: "cs300", A223: "cs300",
  SU95: "cs100", AR85: "bae146", AR1: "bae146",

  // ---- Turboprops ----
  DH8A: "q400", DH8B: "q400", DH8C: "q400", DH8D: "q400",
  AT43: "atr42", AT44: "atr42", AT45: "atr42", AT46: "atr42",
  AT72: "atr42", AT73: "atr42", AT75: "atr42", AT76: "atr42",
  SF34: "atr42", SB20: "atr42", F50: "atr42", F27: "atr42", JS32: "atr42",
  JS41: "atr42", B190: "atr42", BE20: "atr42", BE9L: "atr42", DHC6: "atr42",
  AN24: "atr42", AN26: "atr42", C130: "atr42", C30J: "atr42", A400: "atr42",

  // ---- Business jets ----
  C25A: "citation", C25B: "citation", C25C: "citation", C25M: "citation",
  C500: "citation", C501: "citation", C510: "citation", C525: "citation",
  C550: "citation", C560: "citation", C56X: "citation", C680: "citation",
  C68A: "citation", C700: "citation", C750: "citation",
  CL30: "citation", CL35: "citation", CL60: "citation", GLEX: "citation",
  GL5T: "citation", GL6T: "citation", GL7T: "citation", GLF2: "citation",
  GLF3: "citation", GLF4: "citation", GLF5: "citation", GLF6: "citation",
  G150: "citation", G280: "citation", FA10: "citation", FA20: "citation",
  FA50: "citation", FA7X: "citation", FA8X: "citation", FA6X: "citation",
  F900: "citation", F2TH: "citation", LJ31: "citation", LJ35: "citation",
  LJ40: "citation", LJ45: "citation", LJ55: "citation", LJ60: "citation",
  LJ75: "citation", H25B: "citation", H25C: "citation", E50P: "citation",
  E35L: "citation", E55P: "citation", E545: "citation", E550: "citation", PRM1: "citation",
  HDJT: "citation", EA50: "citation", SF50: "citation", PC24: "citation",
  BE40: "citation", ASTR: "citation",

  // ---- Light aircraft / single props ----
  C150: "pa28", C152: "pa28", C162: "pa28", C172: "pa28", C177: "pa28",
  C182: "pa28", C185: "pa28", C206: "pa28", C207: "pa28", C208: "pa28",
  C210: "pa28", C310: "pa28", C337: "pa28", C340: "pa28", C402: "pa28",
  C414: "pa28", C421: "pa28",
  PA18: "pa28", PA22: "pa28", PA24: "pa28", PA27: "pa28", PA28: "pa28",
  P28A: "pa28", P28B: "pa28", P28R: "pa28", P28T: "pa28", PA31: "pa28",
  PA32: "pa28", PA34: "pa28", PA44: "pa28", PA46: "pa28", P46T: "pa28",
  SR20: "pa28", SR22: "pa28", DA20: "pa28", DA40: "pa28", DA42: "pa28",
  DA62: "pa28", DR40: "pa28", BE23: "pa28", BE33: "pa28", BE35: "pa28",
  BE36: "pa28", BE55: "pa28", BE58: "pa28", BE60: "pa28", M20P: "pa28",
  M20T: "pa28", AA5: "pa28", AC11: "pa28", G115: "pa28", TB10: "pa28",
  TB20: "pa28", TOBA: "pa28", RV7: "pa28", RV8: "pa28", RV10: "pa28",
  P28: "pa28", PC12: "pa28", TBM7: "pa28", TBM8: "pa28", TBM9: "pa28",
  AT3T: "pa28", AT5T: "pa28", AT8T: "pa28", P180: "pa28", S22T: "pa28",
  COZY: "pa28", EVOT: "pa28", EV97: "pa28", FK9: "pa28", GA8: "pa28",
  MO20: "pa28", PIVI: "pa28", SIRA: "pa28", YK52: "pa28", ULAC: "pa28",

  // ---- Gliders ----
  GLID: "ask21", ASK2: "ask21", ASK1: "ask21", DG80: "ask21", DG10: "ask21",
  LS4: "ask21", LS8: "ask21", DISC: "ask21", ASW2: "ask21", PW5: "ask21",

  // ---- Helicopters ----
  EC20: "heli", EC25: "heli", EC30: "heli", EC35: "heli", EC45: "heli",
  EC55: "heli", EC75: "heli", H135: "heli", H145: "heli", H160: "heli",
  A109: "heli", A119: "heli", A139: "heli", A169: "heli", A189: "heli",
  AS32: "heli", AS35: "heli", AS50: "heli", AS55: "heli", AS65: "heli",
  B06: "heli", B06T: "heli", B105: "heli", B212: "heli", B222: "heli",
  B230: "heli", B407: "heli", B412: "heli", B427: "heli", B429: "heli",
  B430: "heli", B47G: "heli", B47J: "heli", R22: "heli", R44: "heli",
  R66: "heli", S61: "heli", S64: "heli", S65: "heli", S70: "heli",
  S76: "heli", S92: "heli", H60: "heli", H47: "heli", H500: "heli",
  H269: "heli", H64: "heli", H53: "heli", H46: "heli", EXPL: "heli",
  NH90: "heli", MI8: "heli", MI24: "heli", MI26: "heli", KA32: "heli",
  LYNX: "heli", PUMA: "heli", GAZL: "heli", ALO3: "heli", EN28: "heli",
  EN48: "heli", HUCO: "heli", AW09: "heli", AS3B: "heli", 
  SCOU: "heli", CABR: "heli", GYRO: "heli"
};

/**
 * Pick the model key for an ICAO type designator.
 *
 * @param {string|null|undefined} typeCode  e.g. "B38M" (any case)
 * @param {Set<string>|string[]} available  model keys that really exist
 * @returns {{key: string, exact: boolean}|null}
 *          `exact` is false when the default model had to stand in.
 *          null only if there are no models at all.
 */
export function chooseModel(typeCode, available) {
  const have = available instanceof Set ? available : new Set(available);
  if (have.size === 0) return null;

  const code = (typeCode || "").toUpperCase().trim();

  // 1. a file named exactly like the type ("A320" -> a320.glb)
  if (code && have.has(code.toLowerCase())) {
    return { key: code.toLowerCase(), exact: true };
  }

  // 2. a known relative
  const relative = TYPE_TO_MODEL[code];
  if (relative && have.has(relative)) {
    return { key: relative, exact: true };
  }

  // 3. the default, or failing that the first model that exists
  const fallback = have.has(CONFIG.defaultModel)
    ? CONFIG.defaultModel
    : [...have].sort()[0];

  return { key: fallback, exact: false };
}
