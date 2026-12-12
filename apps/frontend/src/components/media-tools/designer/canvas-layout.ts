export interface CanvasDimensions {
  width: number;
  height: number;
}

export const fitCanvasToViewport = (
  viewport: CanvasDimensions,
  output: CanvasDimensions,
  padding = 0.85
) => {
  const zoom = Math.min(viewport.width / output.width, viewport.height / output.height) * padding;
  return {
    zoom,
    x: (viewport.width - output.width * zoom) / 2,
    y: (viewport.height - output.height * zoom) / 2,
  };
};
