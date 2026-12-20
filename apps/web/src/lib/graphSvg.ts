type Box = { id: string; position: { x: number; y: number }; data: Record<string, unknown> };
type Link = { source: string; target: string; style?: { strokeDasharray?: unknown } };
function escapeXml(text: string) {
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

// Serialize the visible graph, without copying HTML, handlers or remote resources.
export function graphSvg(nodes: Box[], edges: Link[]) {
  const positions = new Map(nodes.map(n => [n.id, n.position]));
  let width = 200,
    height = 80;
  const boxes = nodes.map(({ position: { x, y }, data, id }) => {
    width = Math.max(width, x + 198);
    height = Math.max(height, y + 72);
    const label = String(data.label);
    const chars = Array.from(label);
    const lines = [chars.slice(0, 22).join(""), chars.slice(22, 44).join("") + (chars.length > 44 ? "…" : "")];
    return (
      '<g transform="translate(' +
      x +
      " " +
      y +
      ')"><title>' +
      escapeXml(id + " · " + label) +
      "</title>" +
      '<rect width="178" height="50" rx="6" fill="#f4f7ff" stroke="#385889"/>' +
      lines.map((line, i) => '<text x="8" y="' + (20 + i * 17) + '">' + escapeXml(line) + "</text>").join("") +
      "</g>"
    );
  });
  const links = edges.map(({ source, target, style }) => {
    const a = positions.get(source),
      b = positions.get(target);
    if (!a || !b) return "";
    const dx = b.x - a.x,
      dy = b.y - a.y;
    const t = 1 / Math.max(Math.abs(dx) / 89, Math.abs(dy) / 25, 1);
    return (
      '<path d="M' +
      (a.x + 89) +
      " " +
      (a.y + 25) +
      " L" +
      (b.x + 89 - dx * t) +
      " " +
      (b.y + 25 - dy * t) +
      '" stroke="#53637c" marker-end="url(#arrow)"' +
      (style?.strokeDasharray ? ' stroke-dasharray="5 4"' : "") +
      "/>"
    );
  });
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' +
    width +
    " " +
    height +
    '" font-family="monospace" font-size="11" fill="#10244c"><defs><marker id="arrow" markerWidth="8" markerHeight="8" refX="8" refY="4" orient="auto"><path d="M0 0L8 4L0 8Z" fill="#53637c"/></marker></defs>' +
    links.join("") +
    boxes.join("") +
    "</svg>"
  );
}
