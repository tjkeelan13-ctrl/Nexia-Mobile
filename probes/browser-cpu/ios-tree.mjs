import { MissingGuestService } from './guest.mjs';

const COLOR = 0;
const PARENT = 4;
const LEFT = 8;
const RIGHT = 12;
const RED = 0;
const BLACK = 1;

// libstdc++'s ARM32 _Rb_tree_node_base stores color followed by three pointers.
export function bindIosTree(guest) {
  const read = (node, field) => guest.readWord(node + field);
  const write = (node, field, value) => guest.writeWord(node + field, value);
  const isRed = (node) => Boolean(node) && read(node, COLOR) === RED;
  const other = (side) => side === LEFT ? RIGHT : LEFT;

  function childEnd(node, side) {
    for (let depth = 0; depth < 64; depth++) {
      const child = read(node, side);
      if (!child) return node;
      node = child;
    }
    throw new MissingGuestService('Guest C plus plus tree depth');
  }

  function rotate(node, root, side) {
    const back = other(side);
    const pivot = read(node, back);
    const moved = read(pivot, side);
    const parent = read(node, PARENT);
    write(node, back, moved);
    if (moved) write(moved, PARENT, node);
    write(pivot, PARENT, parent);
    if (node === read(root, PARENT)) write(root, PARENT, pivot);
    else write(parent, read(parent, LEFT) === node ? LEFT : RIGHT, pivot);
    write(pivot, side, node);
    write(node, PARENT, pivot);
  }

  function insert([goLeft, node, parent, root]) {
    const place = goLeft ? LEFT : RIGHT;
    write(node, PARENT, parent);
    write(node, LEFT, 0);
    write(node, RIGHT, 0);
    write(node, COLOR, RED);
    write(parent, place, node);
    if (parent === root) {
      write(root, PARENT, node);
      write(root, LEFT, node);
      write(root, RIGHT, node);
    } else if (read(root, place) === parent) {
      write(root, place, node);
    }

    for (let depth = 0; node !== read(root, PARENT) && isRed(parent); depth++) {
      if (depth >= 64) throw new MissingGuestService('Guest C plus plus tree depth');
      const grandparent = read(parent, PARENT);
      const side = read(grandparent, LEFT) === parent ? LEFT : RIGHT;
      const back = other(side);
      const uncle = read(grandparent, back);
      if (isRed(uncle)) {
        write(parent, COLOR, BLACK);
        write(uncle, COLOR, BLACK);
        write(grandparent, COLOR, RED);
        node = grandparent;
        parent = read(node, PARENT);
        continue;
      }
      if (read(parent, back) === node) {
        rotate(parent, root, side);
        [node, parent] = [parent, node];
      }
      write(parent, COLOR, BLACK);
      write(grandparent, COLOR, RED);
      rotate(grandparent, root, back);
      break;
    }
    write(read(root, PARENT), COLOR, BLACK);
  }

  function increment([node]) {
    const right = read(node, RIGHT);
    if (right) return childEnd(right, LEFT);
    let parent = read(node, PARENT);
    for (let depth = 0; node === read(parent, RIGHT); depth++) {
      if (depth >= 64) throw new MissingGuestService('Guest C plus plus tree depth');
      node = parent;
      parent = read(parent, PARENT);
    }
    return read(node, RIGHT) !== parent ? parent : node;
  }

  function decrement([node]) {
    let parent = read(node, PARENT);
    if (isRed(node) && read(parent, PARENT) === node) return read(node, RIGHT);
    const left = read(node, LEFT);
    if (left) return childEnd(left, RIGHT);
    for (let depth = 0; node === read(parent, LEFT); depth++) {
      if (depth >= 64) throw new MissingGuestService('Guest C plus plus tree depth');
      node = parent;
      parent = read(parent, PARENT);
    }
    return parent;
  }

  const calls = {
    __ZSt29_Rb_tree_insert_and_rebalancebPSt18_Rb_tree_node_baseS0_RS_: insert,
    __ZSt18_Rb_tree_incrementPSt18_Rb_tree_node_base: increment,
    __ZSt18_Rb_tree_decrementPSt18_Rb_tree_node_base: decrement,
  };
  return (name) => Object.hasOwn(calls, name) ? guest.hostFunction(name, calls[name]) : undefined;
}
