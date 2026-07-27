/**
 * Minimal RFC 4180 CSV reader.
 *
 * Enough for the manifests this tool consumes: quoted fields, escaped quotes,
 * embedded commas and newlines, and whichever line ending the file arrived
 * with. Returns an array of objects keyed by the header row.
 */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let started = false;

  // Strip a UTF-8 BOM; Excel adds one and it would poison the first header.
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  const endField = () => {
    row.push(field);
    field = '';
    started = false;
  };
  const endRow = () => {
    endField();
    // Ignore blank trailing lines.
    if (row.length > 1 || row[0] !== '') rows.push(row);
    row = [];
  };

  for (let i = 0; i < text.length; i++) {
    const char = text[i];

    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"' && !started) {
      quoted = true;
      started = true;
    } else if (char === ',') {
      endField();
    } else if (char === '\r') {
      if (text[i + 1] === '\n') i++;
      endRow();
    } else if (char === '\n') {
      endRow();
    } else {
      field += char;
      started = true;
    }
  }

  if (field !== '' || row.length > 0) endRow();
  if (rows.length === 0) return [];

  const header = rows[0];
  return rows.slice(1).map((cells) => {
    const record = {};
    for (let i = 0; i < header.length; i++) record[header[i]] = cells[i] ?? '';
    return record;
  });
}
