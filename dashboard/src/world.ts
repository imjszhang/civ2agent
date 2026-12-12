// Shared by the launch form and /play. Only serialized dialog choices are passed
// to --spec. The CLI also accepts paths, which the browser must never supply.
export const difficulties = {
  chieftain: "酋长",
  warlord: "军阀",
  prince: "王子",
  king: "国王",
  emperor: "皇帝",
  deity: "神级",
};
export const sizes = { small: "小", medium: "中", large: "大" };
export const barbarians = { villages: "只在村中", roaming: "四处漫游", restless: "永无宁日", raging: "猛烈出击" };
export type World = {
  tribe: string;
  difficulty: keyof typeof difficulties;
  map_size: keyof typeof sizes;
  civs: number;
  barbarians: keyof typeof barbarians;
  rules: "standard";
};
export function validWorld(value: unknown): value is World {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const world = value as World;
  return (
    Object.keys(world).length === 6 &&
    typeof world.tribe === "string" &&
    world.tribe.trim().length > 0 &&
    world.tribe.length <= 40 &&
    typeof world.difficulty === "string" &&
    Object.hasOwn(difficulties, world.difficulty) &&
    typeof world.map_size === "string" &&
    Object.hasOwn(sizes, world.map_size) &&
    typeof world.barbarians === "string" &&
    Object.hasOwn(barbarians, world.barbarians) &&
    world.rules === "standard" &&
    Number.isInteger(world.civs) &&
    world.civs >= 3 &&
    world.civs <= 7
  );
}
