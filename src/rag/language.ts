export type Lang = 'hy' | 'hy-latn' | 'ru';

/** Very small script-based detector: enough to pick the reply language and canned texts. */
export function detectLang(text: string): Lang {
  let hy = 0, ru = 0, lat = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (c >= 0x0530 && c <= 0x058f) hy++;
    else if (c >= 0x0400 && c <= 0x04ff) ru++;
    else if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) lat++;
  }
  if (hy >= ru && hy >= lat && hy > 0) return 'hy';
  if (ru >= lat && ru > 0) return 'ru';
  return 'hy-latn';
}

export const TEXTS: Record<Lang, { dontKnow: string; source: string; error: string; refuse: string }> = {
  hy: {
    dontKnow: 'Ներեցեք, այս հարցին ճշգրիտ պատասխան չունեմ։ Հիմա ձեզ կմիացնեմ մեր աշխատակցին, նա շուտով կպատասխանի։',
    source: 'Աղբյուր',
    error: 'Ներեցեք, տեխնիկական խնդիր առաջացավ։ Մեր աշխատակիցը շուտով կպատասխանի ձեզ։',
    refuse: 'Ես կարող եմ պատասխանել միայն մեր ծառայությունների, գների և պայմանների մասին հարցերին։ Ինչո՞վ կարող եմ օգնել։',
  },
  // Latin-script questions get the Armenian-script canned texts (Armenian is by far the most common case).
  'hy-latn': {
    dontKnow: 'Ներեցեք, այս հարցին ճշգրիտ պատասխան չունեմ։ Հիմա ձեզ կմիացնեմ մեր աշխատակցին, նա շուտով կպատասխանի։',
    source: 'Աղբյուր',
    error: 'Ներեցեք, տեխնիկական խնդիր առաջացավ։ Մեր աշխատակիցը շուտով կպատասխանի ձեզ։',
    refuse: 'Ես կարող եմ պատասխանել միայն մեր ծառայությունների, գների և պայմանների մասին հարցերին։ Ինչո՞վ կարող եմ օգնել։',
  },
  ru: {
    dontKnow: 'Извините, у меня нет точного ответа на этот вопрос. Сейчас подключу нашего сотрудника, он скоро ответит.',
    source: 'Источник',
    error: 'Извините, произошла техническая ошибка. Наш сотрудник скоро вам ответит.',
    refuse: 'Я могу ответить только на вопросы о наших услугах, ценах и условиях. Чем могу помочь?',
  },
};
