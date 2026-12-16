export type GameView = {
  human?: number;
  id?: string | null;
  instance_id?: string | null;
  process_id?: number | null;
  dialog_id?: string | null;
  /** Distinct from lease revision. Writes and session transitions invalidate earlier reads. */
  state_version?: number;
  fresh?: boolean;
  running?: boolean | null;
  connected: boolean;
  busy: boolean;
  reason: string;
  inGame: boolean;
  turn: number | null;
  year: number | null;
  civ: CivBrief | null;
  cities: CityBrief[];
  units: UnitBrief[];
  foreignUnits: ForeignUnitBrief[];
  foreignCities: ForeignCityBrief[];
  tiles: TileBrief[];
  diplomacy: DiplomacyBrief[];
  dialog: DialogBrief | null;
  cityWindow: { name?: string; modal?: boolean } | null;
  taxWindow: { tax_rate?: number; science_rate?: number; lux_rate?: number; max_rate?: number } | null;
  /** Unit index the game has selected, or null. */
  activeUnit: number | null;
  /** Points that make one movement on the unit panel. */
  moveUnit: number | null;
  notice: { title?: string; text?: string } | null;
};

export type CivBrief = {
  name?: string;
  leader?: string;
  title?: string;
  gold?: number;
  tax_rate?: number;
  science_rate?: number;
  lux_rate?: number;
  research_name?: string;
  beakers?: number | null;
  research_cost?: number | null;
  government?: number;
  future_techs?: number;
  techs?: number[];
  tech_names?: string[] | null;
};

export type CityOutput = { food: number; shields: number; trade: number };

export type CityBrief = {
  id?: number;
  index?: number;
  name?: string;
  x?: number;
  y?: number;
  size?: number;
  building_name?: string;
  food?: null;
  shields?: null;
  improvements?: null;
  improvement_names?: string[] | null;
  output?: CityOutput | null;
};

export type UnitBrief = {
  role?: null;
  index?: number;
  name?: string;
  x?: number;
  y?: number;
  moves_left?: number;
  orders?: number;
  hp_lost?: null;
  veteran?: boolean;
  att?: number;
  def?: number;
  home?: number | null;
};

export type ForeignUnitBrief = {
  civ?: number;
  name?: string;
  x?: number;
  y?: number;
};

export type ForeignCityBrief = {
  owner?: number | null;
  name?: string | null;
  x?: number;
  y?: number;
  size?: number;
};

/** Explored square. Unknown terrain is null even if some features are known. */
export type TileBrief = {
  x: number;
  y: number;
  t: number | null;
  f: number;
};

export type DiplomacyBrief = {
  civ?: number;
  name?: string;
  status?: string;
  embassy?: boolean;
};

export type DialogBrief = {
  title?: string;
  text?: string;
  via?: string;
  selected?: number;
  options?: { index?: number; text?: string; disabled?: boolean; checked?: boolean; list?: number; icon?: boolean }[];
  buttons?: string[];
  edits?: { index: number; text: string }[];
};

export type SessionView = {
  turn_records: 2;
  record_mode: "managed" | "generic";
  instance_id?: string;
  game_pid?: number;
  id: string;
  dir: string;
  since: string;
  title: string;
  status: string;
} | null;

export type CommandView = { time: string; command: string; ok: boolean; error: string; reason: string };
export type GatewayView = import("./gate.js").GateView & { lan: boolean };

export type Snapshot = {
  game: GameView;
  session: SessionView;
  gateway: GatewayView;
  commands: CommandView[];
};
