/** A one-page PDF. With `locked` it is encrypted with a password that nobody knows (the key entries are arbitrary). */
export function pdfFixture(locked = false): Buffer {
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>",
  ];
  if (locked) objects.push(`<</Filter/Standard/V 1/R 2/O<${"11".repeat(32)}>/U<${"22".repeat(32)}>/P -4>>`);
  let text = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const at = text.length;
    text += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return String(at).padStart(10, "0") + " 00000 n \n";
  });
  const xref = text.length;
  const id = `<${"33".repeat(16)}>`;
  const size = objects.length + 1;
  text += `xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}trailer\n`;
  text += `<</Size ${size}/Root 1 0 R${locked ? `/Encrypt 4 0 R/ID[${id}${id}]` : ""}>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text, "latin1");
}
