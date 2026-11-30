import { MissingGuestService } from './guest.mjs';

export function bindIosAlerts(guest, objc, present) {
  const selections = [];
  let open = 0;

  objc.on('UIAlertView', '-initWithTitle:message:delegate:cancelButtonTitle:otherButtonTitles:',
    (receiver, title, message, stack) => {
      const text = (pointer) => pointer ? objc.readString(pointer) : '';
      const delegate = guest.readWord(stack);
      const cancel = guest.readWord(stack + 4);
      const buttons = cancel ? [text(cancel)] : [];
      for (let i = 0; i < 16; i++) {
        const item = guest.readWord(stack + 8 + i * 4);
        if (!item) break;
        buttons.push(text(item));
        if (i === 15) throw new MissingGuestService('UIKit alert button capacity');
      }
      Object.assign(objc.objects.get(receiver), {
        title: text(title), message: text(message), delegate, buttons, cancel: cancel ? 0 : -1,
      });
      return receiver;
    });
  objc.on('UIAlertView', '-numberOfButtons', (receiver) => objc.objects.get(receiver).buttons.length);
  objc.on('UIAlertView', '-cancelButtonIndex', (receiver) => objc.objects.get(receiver).cancel);
  objc.on('UIAlertView', '-addButtonWithTitle:', (receiver, value) => {
    const alert = objc.objects.get(receiver);
    if (alert.buttons.length >= 16) throw new MissingGuestService('UIKit alert button capacity');
    return alert.buttons.push(objc.readString(value)) - 1;
  });
  objc.on('UIAlertView', '-show', (receiver) => {
    if (!present) throw new MissingGuestService('UIKit alert interaction');
    const { title, message, buttons, cancel } = objc.objects.get(receiver);
    if (!buttons.length || open) throw new MissingGuestService('UIKit alert presentation');
    open = receiver;
    objc.retain(receiver);
    present({ title, message, buttons: buttons.slice(), cancel }, (index) => {
      if (open === receiver && Number.isInteger(index) && index >= 0 && index < buttons.length && !selections.length) {
        selections.push({ receiver, index });
      }
    });
  });

  return {
    get open() { return Boolean(open); },
    async drain() {
      const selection = selections.shift();
      if (!selection) return undefined;
      const { receiver, index } = selection;
      open = 0;
      const delegate = objc.objects.get(receiver)?.delegate;
      try {
        if (!delegate) return undefined;
        for (const selector of ['alertView:clickedButtonAtIndex:', 'alertView:willDismissWithButtonIndex:',
          'alertView:didDismissWithButtonIndex:']) {
          if (!objc.find(objc.objects.get(delegate)?.cls, selector)) continue;
          const result = await objc.invoke(delegate, selector, receiver, index);
          if (result.stop !== 'return') return result;
        }
      } finally {
        objc.release(receiver);
      }
    },
  };
}
