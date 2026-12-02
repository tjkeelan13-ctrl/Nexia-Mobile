import { MissingGuestService } from './guest.mjs';

export function bindIosGameKit(objc, blocks) {
  const player = objc.newObject(objc.hostClass('GKLocalPlayer'), { immortal: true });
  const error = objc.newObject(objc.hostClass('NSError'), {
    immortal: true, domain: 'GKErrorDomain', code: 6, description: 'Game Center is unavailable in this browser.',
  });
  const pending = [];

  function defer(callback, stack, args) {
    if (!callback) return;
    if (pending.length >= 16) throw new MissingGuestService('iOS GameKit callback capacity');
    pending.push({ block: blocks.copy(callback, stack), args });
  }
  function finishOffline(_object, callback, _unused, stack) {
    defer(callback, stack, [error]);
  }
  function loadOffline(_receiver, callback, _unused, stack) {
    defer(callback, stack, [0, error]);
  }

  objc.on('GKLocalPlayer', '+localPlayer', () => player);
  objc.on('GKLocalPlayer', '-isAuthenticated', () => 0);
  objc.on('GKLocalPlayer', '-authenticateWithCompletionHandler:', finishOffline);
  objc.on('GKAchievement', '+loadAchievementsWithCompletionHandler:', loadOffline);
  objc.on('GKAchievementDescription', '+loadAchievementDescriptionsWithCompletionHandler:', loadOffline);
  objc.on('GKScore', '-initWithCategory:', (receiver, category) => {
    objc.objects.get(receiver).category = objc.readString(category);
    return receiver;
  });
  objc.on('GKScore', '-setValue:', (receiver, low, high) => {
    objc.objects.get(receiver).score = BigInt.asIntN(64, BigInt(low) | (BigInt(high) << 32n));
  });
  objc.on('GKScore', '-reportScoreWithCompletionHandler:', finishOffline);

  return async function drainGameKit() {
    const completion = pending.shift();
    if (!completion) return;
    const result = await blocks.invoke(completion.block, ...completion.args);
    if (result.stop !== 'return') return result;
  };
}
