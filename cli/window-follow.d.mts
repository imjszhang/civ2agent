type Row = Record<string, unknown>;
export type Sample = {id: string; serial: number; action: string; name?: string; slot?: number | null; signature: string; handle?: number};
export type WindowFollow = {request: string; original: Sample; target: Sample};
export function windowSample(value: Row, pid: number, native?: boolean): Sample | undefined;
export function modalOrigin(command: string, value: Row, pid: number, turn: number, native?: boolean): Sample | undefined;
export function currentPrompt(previous?: Sample, next?: Sample, native?: boolean): boolean;
export function responsePrompt(before: Sample | undefined, next: Sample | undefined, value: Row, native?: boolean): boolean;
export function followWindow(previous: WindowFollow | undefined, before: Sample | undefined, action: string,
  result: Row, pid: number, turn: number, native?: boolean): WindowFollow | null | undefined;
