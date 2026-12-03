export function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}
export function definitionList(rows) {
  const list = element('dl');
  for (const [label, value] of rows) list.append(element('dt', label), element('dd', value));
  return list;
}
