type Row = Record<string, unknown>;
export type Surface = "controls" | "list" | "palace" | "wonder" | "movie" | "pedia" | "intelligence";
export type Sample = {id: string; serial: number; action: string; name?: string; slot?: number | null; signature: string; handle?: number;
  list_hash?:string; under?:{city:number|null;name:string}; surface?:Surface; scene?:number; palace?:number[]};
export function dialogType(box: unknown, native?: boolean): Surface | undefined;
export function promptEnded(before: Sample, value: Row, pid: number, advanced: boolean): boolean;
export function canLeave(target: Sample): boolean;
export type WindowFollow = {
  requests: string[]; cities: Pick<Sample,"name"|"slot">[]; stackable: boolean; target: Sample;
};
export function windowSample(value: Row, pid: number, native?: boolean): Sample | undefined;
export function modalOrigin(command: string, value: Row, pid: number, turn: number, native?: boolean): Sample | undefined;
export function currentPrompt(previous?: Sample, next?: Sample, native?: boolean): boolean;
export function arrivalPrompt(before: Sample | undefined, next: Sample | undefined, native?: boolean): boolean;
export function responsePrompt(before: Sample | undefined, next: Sample | undefined, value: Row, native?: boolean): boolean;
export function followWindow(previous: WindowFollow | undefined, before: Sample | undefined, action: string,
  result: Row, pid: number, turn: number, native?: boolean): WindowFollow | null | undefined;
