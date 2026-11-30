const CARTOON_WARS_114 = 'dab02a3bbc0a3c930fcc87f7cafe3007a11eab677b030760fae9b164113d9904';

export async function matchesUpgradeCheckpoint(executable) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', executable));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('') === CARTOON_WARS_114;
}

// Layout of the ARMv7 executable identified above. The game already writes its
// own stage, gold and upgrades after a victory. Trigger the same serializer at
// an accepted purchase in the Upgrade menu, where those values were only in RAM.
const GAME_CONTAINER = 0x27544;
const GAME_STATE_POINTER = 0x44;
const ORIGINAL_SAVE = 0xae2d;
const SCENE = 0x1a070;
const UPGRADE_MENU = 9;
const AUTO_SAVE = 0x33fc4;
const SLOT = 0x33fdc;
const GOLD = 0x33ff4;
const STAGE = 0x33ff8;
const UPGRADES = 0x33ffc;

export function bindUpgradeCheckpoint(guest) {
  let previous;
  return async function checkpoint() {
    const container = guest.readWord(GAME_CONTAINER);
    const state = container && guest.readWord(container + GAME_STATE_POINTER);
    if (!state || guest.readWord(state + SCENE) !== UPGRADE_MENU) {
      previous = undefined;
      return;
    }
    const next = {
      state, slot: guest.readWord(state + SLOT), stage: guest.readWord(state + STAGE), gold: guest.readWord(state + GOLD),
      levels: Array.from({ length: 20 }, (_, index) => guest.readWord(state + UPGRADES + index * 4)),
    };
    const before = previous;
    previous = next;
    if (!before || before.state !== state || before.slot !== next.slot || before.stage !== next.stage ||
      before.gold <= next.gold || !next.levels.some((level, i) => level > before.levels[i]) ||
      guest.readWord(state + AUTO_SAVE) !== 1) return;
    const result = await guest.callAsync(ORIGINAL_SAVE, [state]);
    if (result.stop !== 'return') return result;
  };
}
