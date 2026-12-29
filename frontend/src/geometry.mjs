export const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
export function boundedView(view) {
  const width = clamp(view.w, 1000 / 3, 1000);
  const height = width * 0.7;
  return { x: clamp(view.x, 0, 1000 - width), y: clamp(view.y, 0, 700 - height), w: width, h: height };
}
export function zoomView(view, factor, point = { x: view.x + view.w / 2, y: view.y + view.h / 2 }) {
  const width = clamp(view.w * factor, 1000 / 3, 1000), ratio = width / view.w;
  return boundedView({ x: point.x - (point.x - view.x) * ratio, y: point.y - (point.y - view.y) * ratio, w: width });
}
export function covers(sensor, x, y) {
  const dx = x - sensor.x, dy = y - sensor.y;
  if (sensor.type === 'IR') return (dx / sensor.radius_x_km) ** 2 + (dy / sensor.radius_y_km) ** 2 <= 1;
  const angle = ((Math.atan2(dy, dx) * 180 / Math.PI - sensor.heading_deg + 540) % 360) - 180;
  return Math.hypot(dx, dy) <= sensor.range_km && Math.abs(angle) <= sensor.aperture_deg / 2;
}
export function sectorPath(sensor) {
  if (sensor.aperture_deg >= 360) {
    const x = sensor.x * 10, y = sensor.y * 10, r = sensor.range_km * 10;
    return `M${x - r},${y} a${r},${r} 0 1 0 ${2 * r},0 a${r},${r} 0 1 0 ${-2 * r},0 Z`;
  }
  const radians = angle => angle * Math.PI / 180;
  const angleA = radians(sensor.heading_deg - sensor.aperture_deg / 2);
  const angleB = radians(sensor.heading_deg + sensor.aperture_deg / 2);
  const x = sensor.x * 10, y = sensor.y * 10, r = sensor.range_km * 10;
  return `M${x},${y} L${x + r * Math.cos(angleA)},${y + r * Math.sin(angleA)} A${r},${r} 0 0 1 ${x + r * Math.cos(angleB)},${y + r * Math.sin(angleB)} Z`;
}
