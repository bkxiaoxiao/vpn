export function createToolbarIcons(active) {
  if (typeof OffscreenCanvas !== "function") return null;
  const icons = {};
  for (const size of [16, 32, 48]) {
    const canvas = new OffscreenCanvas(size, size);
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.scale(size / 48, size / 48);
    context.fillStyle = active ? "#216f57" : "#9ba3a0";
    context.beginPath();
    context.roundRect(2, 2, 44, 44, 12);
    context.fill();
    context.strokeStyle = "#ffffff";
    context.lineWidth = 4.5;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.beginPath();
    context.moveTo(14, 34);
    context.lineTo(34, 14);
    context.moveTo(20, 14);
    context.lineTo(34, 14);
    context.lineTo(34, 28);
    context.stroke();
    icons[size] = context.getImageData(0, 0, size, size);
  }
  return icons;
}
