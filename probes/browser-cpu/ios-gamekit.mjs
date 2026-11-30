import { MissingGuestService } from './guest.mjs';

export function bindIosGameKit(objc, blocks) {
  const player = objc.newObject(objc.hostClass('GKLocalPlayer'), { immortal: true });
  const error = objc.newObject(objc.hostClass('NSError'), {
    immortal: true, domain: 'GKErrorDomain', code: 6, description: 'Game Center is unavailable in this browser.',
  });
  const pending = [];

  function finishOffline(_object, callback, _unused, stack) {
    if (!callback) return;
    if (pending.length >= 16) throw new MissingGuestService('iOS GameKit callback capacity');
    pending.push(blocks.copy(callback, stack));
  }

  objc.on('GKLocalPlayer', '+localPlayer', () => player);
  objc.on('GKLocalPlayer', '-isAuthenticated', () => 0);
  objc.on('GKLocalPlayer', '-authenticateWithCompletionHandler:', finishOffline);
  objc.on('GKScore', '-initWithCategory:', (receiver, category) => {
    objc.objects.get(receiver).category = objc.readString(category);
    return receiver;
  });
  objc.on('GKScore', '-setValue:', (receiver, low, high) => {
    objc.objects.get(receiver).score = BigInt.asIntN(64, BigInt(low) | (BigInt(high) << 32n));
  });
  objc.on('GKScore', '-reportScoreWithCompletionHandler:', finishOffline);

  return async function drainGameKit() {
    const callback = pending.shift();
    if (!callback) return;
    const result = await blocks.invoke(callback, error);
    if (result.stop !== 'return') return result;
  };
}
