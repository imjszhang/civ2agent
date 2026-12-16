import type { CommandView } from "./types.js";

export const KEEP_COMMANDS = 80;
export function retainTail<T>(items: T[], limit: number): void {
  if (items.length > limit) items.splice(0, items.length - limit);
}

export function retainCommands(commands: CommandView[]): void {
  retainTail(commands, KEEP_COMMANDS);
}
