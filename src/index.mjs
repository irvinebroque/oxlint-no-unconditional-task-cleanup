import { propertyName } from './ast.mjs';
import { find, guarded, implies, owner, qualifyingRule, reaches, same } from './flow.mjs';
import { globalName, origin, unwrap } from './value-origin.mjs';

const method = (node) => (node?.type === 'CallExpression' ? propertyName(node.callee) : undefined);
const receiver = (call) => call.callee.object;

function keyed(source, one, two) {
  return (
    same(source, receiver(one), receiver(two)) && same(source, one.arguments[0], two.arguments[0])
  );
}

function compared(test, truth, predicate) {
  test = unwrap(test);
  if (test.type === 'UnaryExpression' && test.operator === '!') {
    return compared(test.argument, !truth, predicate);
  }
  if (
    test.type === 'LogicalExpression' &&
    (truth ? test.operator === '&&' : test.operator === '||')
  ) {
    return compared(test.left, truth, predicate) || compared(test.right, truth, predicate);
  }
  return (
    test.type === 'BinaryExpression' &&
    (truth ? ['===', '=='] : ['!==', '!=']).includes(test.operator) &&
    (predicate(test.left, test.right) || predicate(test.right, test.left))
  );
}

function fnBodyDeletes(body, call) {
  return (
    body === call ||
    (body.type === 'BlockStatement' && body.body.length === 1 && body.body[0] === call.parent)
  );
}

function replacesTask(source, set, outer) {
  const fn = owner(set);
  const key = set.arguments[0];
  if (
    !fn.params?.some((p) => p.type === 'Identifier' && same(source, key, p)) ||
    fn.body.type !== 'BlockStatement'
  ) {
    return false;
  }
  const [first, install, last] = fn.body.body;
  if (
    install !== set.parent ||
    first.type !== 'VariableDeclaration' ||
    first.kind !== 'const' ||
    first.declarations.length !== 1
  ) {
    return false;
  }
  const task = origin(source, set.arguments[1]);
  if (
    task !== first.declarations[0].init ||
    task.type !== 'CallExpression' ||
    method(task) === 'get'
  ) {
    return false;
  }
  return outer === last || (last?.type === 'ReturnStatement' && last.argument === outer);
}

export const rule = qualifyingRule(
  /finally|\\u/u,
  (source, report) => {
    const sets = [];
    const cleanups = [];
    return {
      CallExpression(node) {
        if (method(node) === 'set' && node.arguments.length === 2) {
          sets.push(node);
        }
        if (method(node) !== 'delete') {
          return;
        }
        const fn = owner(node);
        const around = fn.parent;
        if (method(around) === 'finally' && around.arguments[0] === fn) {
          cleanups.push({ node, outer: around, task: receiver(around) });
        }
        for (let child = node; child && child !== fn; child = child.parent) {
          if (child.parent.type === 'TryStatement' && child === child.parent.finalizer) {
            cleanups.push({ node, outer: child.parent, block: child.parent.block });
          }
        }
      },
      'Program:exit'() {
        for (const { node, outer, task, block } of cleanups) {
          for (const set of sets) {
            if (!keyed(source, node, set) || owner(set) !== owner(outer)) {
              continue;
            }
            const value = set.arguments[1];
            const pending = task
              ? same(source, value, task) || same(source, value, outer)
              : find(
                  block,
                  (item) => item.type === 'AwaitExpression' && same(source, item.argument, value),
                );
            if (!pending || !(reaches(set, outer) || same(source, outer, value))) {
              continue;
            }
            if (
              guarded(node, (test, truth) =>
                compared(
                  test,
                  truth,
                  (left, right) =>
                    method(left) === 'get' &&
                    keyed(source, node, left) &&
                    same(source, right, value),
                ),
              )
            ) {
              continue;
            }
            const map = origin(source, receiver(set));
            const created =
              map.type === 'NewExpression' &&
              ['Map', 'WeakMap'].includes(globalName(source, map.callee));
            let inLoop = false;
            for (let parent = set.parent; parent && parent !== owner(set); parent = parent.parent) {
              if (/^(?:For|DoWhile|While)/u.test(parent.type)) {
                inLoop = true;
              }
            }
            if (created && owner(map) === owner(set) && !inLoop) {
              continue;
            }
            if (
              pending &&
              method(origin(source, value)) === 'get' &&
              keyed(source, set, origin(source, value))
            ) {
              continue;
            }
            if (
              guarded(set, (test, truth) =>
                implies(test, truth, (part, positive) => {
                  const check = origin(source, part);
                  return (
                    !positive && ['get', 'has'].includes(method(check)) && keyed(source, set, check)
                  );
                }),
              )
            ) {
              continue;
            }
            // Restrict enforcement to a shared native map, a direct install,
            // and a cleanup with no branch and no earlier competing guard.
            const unconditional = task
              ? fnBodyDeletes(owner(node).body, node)
              : outer.finalizer.body.length === 1 && outer.finalizer.body[0] === node.parent;
            report(
              node,
              'A late completion can delete a newer entry. Check that this key still holds the same task before deleting it.',
              created &&
                owner(map).type === 'Program' &&
                replacesTask(source, set, outer) &&
                unconditional,
            );
            break;
          }
        }
      },
    };
  },
  /delete|\\u/u,
  {
    type: 'problem',
    docs: {
      description:
        'Disallow unconditional map.delete(key) in finally after storing an async task under the same key.',
    },
  },
);

export default {
  meta: { name: 'oxlint-no-unconditional-task-cleanup' },
  rules: {
    'no-unconditional-task-cleanup': rule,
  },
};
