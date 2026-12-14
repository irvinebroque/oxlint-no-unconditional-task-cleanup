const SKIP_KEYS = new Set(['parent', 'loc', 'range', 'tokens', 'comments']);

let visitorKeys;

export function setVisitorKeys(keys) {
  if (keys && typeof keys === 'object') {
    visitorKeys = keys;
  }
}

function childKeys(node) {
  const configured = visitorKeys?.[node.type];
  if (configured) {
    return configured;
  }
  return Object.keys(node).filter((key) => !SKIP_KEYS.has(key));
}

export function walk(node, visitor, parent) {
  if (!node || typeof node !== 'object' || typeof node.type !== 'string') {
    return;
  }
  if (visitor(node, parent) === false) {
    return;
  }
  for (const key of childKeys(node)) {
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item && typeof item === 'object' && typeof item.type === 'string') {
          walk(item, visitor, node);
        }
      }
    } else if (child && typeof child === 'object' && typeof child.type === 'string') {
      walk(child, visitor, node);
    }
  }
}
