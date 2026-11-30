// -----------------------------------------------------------------------------
// Small RFC 4180 CSV parser: quoted fields, doubled quotes, CRLF, UTF-8 BOM.
// -----------------------------------------------------------------------------

export function parseCsv(text) {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let fresh = true; // nothing read yet in this field: only there does a quote open a quoted field

  for (let i = 0; i < input.length; i += 1) {
    const c = input[i];
    if (quoted) {
      if (c === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"' && fresh) {
      quoted = true;
      fresh = false;
    } else if (c === ',') {
      row.push(field);
      field = '';
      fresh = true;
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && input[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      fresh = true;
    } else {
      // A quote inside an unquoted field (« Écran 5" ») is a plain character: it never
      // swallows the rest of the file.
      field += c;
      fresh = false;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  // Drop fully empty lines (trailing newline, blank lines).
  return rows.filter((r) => r.some((cell) => cell.trim() !== ''));
}
