export function show(node, text, error = false) {
  node.textContent = text;
  node.dataset.kind = error ? 'error' : 'status';
}
export function handle(node, callback) {
  return async (event) => {
    try { await callback(event); }
    catch (error) { show(node, error.message, true); }
  };
}
