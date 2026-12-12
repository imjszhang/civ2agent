import type { TileBrief } from "../../src/types";
import { makeRelief, mapPixels } from "./terrain";

// Path2D objects aren't transferable. The interactive grid stays on the main thread.
self.onmessage = ({ data }: MessageEvent<TileBrief[]>) => {
  const { canvas, ...geometry } = makeRelief(data, mapPixels);
  const bitmap = (canvas as OffscreenCanvas).transferToImageBitmap();
  self.postMessage({ ...geometry, canvas: bitmap }, { transfer: [bitmap] });
};
