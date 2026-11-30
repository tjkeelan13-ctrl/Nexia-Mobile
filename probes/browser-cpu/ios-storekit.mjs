// A WebKit session has no StoreKit payment queue. Preserve the guest's
// capability check and deliver the original request failure callbacks.
export function bindIosStoreKit(objc) {
  const queue = objc.newObject(objc.hostClass('SKPaymentQueue'), { immortal: true });
  const error = objc.newObject(objc.hostClass('NSError'), { immortal: true });
  const pending = new Set();
  const observers = new Set();
  let restoring = false;
  objc.on('NSError', '-localizedDescription', () => objc.stringObject('Purchases are unavailable in this browser.'));
  objc.on('NSError', '-domain', () => objc.stringObject('SKErrorDomain'));
  objc.on('NSError', '-code', () => 4); // SKErrorPaymentNotAllowed

  objc.on('SKPaymentQueue', '+defaultQueue', () => queue);
  objc.on('SKPaymentQueue', '+canMakePayments', () => 0);
  objc.on('SKPaymentQueue', '-addTransactionObserver:', (_receiver, observer) => {
    if (observer) observers.add(observer);
  });
  objc.on('SKPaymentQueue', '-removeTransactionObserver:', (_receiver, observer) => { observers.delete(observer); });
  objc.on('SKPaymentQueue', '-restoreCompletedTransactions', () => { restoring = true; });

  objc.on('SKProductsRequest', '-initWithProductIdentifiers:', (receiver) => receiver);
  objc.on('SKRequest', '-setDelegate:', (receiver, delegate) => { objc.objects.get(receiver).delegate = delegate; });
  objc.on('SKRequest', '-start', (receiver) => {
    if (!pending.has(receiver)) {
      objc.retain(receiver);
      pending.add(receiver);
    }
  });
  objc.on('SKRequest', '-cancel', (receiver) => { if (pending.delete(receiver)) objc.release(receiver); });

  async function notify(delegate, selector, sender) {
    if (!objc.find(objc.objects.get(delegate)?.cls, selector)) return undefined;
    const result = await objc.invoke(delegate, selector, sender, error);
    if (result.stop !== 'return') return result;
  }

  return async function drainStoreKit() {
    if (restoring) {
      restoring = false;
      for (const observer of observers) {
        const stopped = await notify(observer, 'paymentQueue:restoreCompletedTransactionsFailedWithError:', queue);
        if (stopped) return stopped;
      }
    }
    const request = pending.values().next().value;
    if (!request) return undefined;
    pending.delete(request);
    try {
      return await notify(objc.objects.get(request)?.delegate, 'request:didFailWithError:', request);
    } finally {
      objc.release(request);
    }
  };
}
