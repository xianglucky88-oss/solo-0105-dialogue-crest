export function save(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function saveJson(value, filename) {
  save(new Blob([JSON.stringify(value, null, 2)], {type: 'application/json'}), filename);
}
