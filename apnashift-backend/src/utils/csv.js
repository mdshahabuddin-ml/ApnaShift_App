// CSV export helpers (Phase I). RFC-4180-ish: CRLF rows, quotes when a cell
// contains a comma/quote/newline, inner quotes doubled. Cells are stringified
// (numbers lose nothing; null/undefined become empty).
function escCell(v) {
  if (v == null) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// columns: [[key, header], ...]; rows: objects with those keys.
export function toCsv(columns, rows) {
  const head = columns.map(([, header]) => header).join(',');
  const body = rows.map((row) => columns.map(([key]) => escCell(row[key])).join(','));
  return [head, ...body].join('\r\n') + '\r\n';
}

export function sendCsv(res, filename, columns, rows) {
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  return res.send(toCsv(columns, rows));
}
