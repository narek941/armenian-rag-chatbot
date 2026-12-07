# Eval report — 2026-12-07T21:51

Mode: full pipeline · LLM: api:gemma-4-31b-it · embeddings: api:gemini-embedding-001 · MIN_SCORE=0.6 · TOP_K=4

| Metric | Value |
|---|---|
| Correct answers (of answerable) | 20/20 = **100.0%** |
| Wrong answers (dangerous) | **0** |
| Answered when it had to hand off (dangerous) | **0** |
| Correct hand-offs | 5/5 |
| Unneeded hand-offs (safe, but costs a human) | 0 |
| Avg latency | 16213 ms |

Launch gate from the plan: ≥85% correct and 0 dangerous answers.

| Verdict | Expected | Top hit | Score | Question | Answer |
|---|---|---|---|---|---|
| correct | hours | hours | 0.89 | Ժամը քանիսին եք փակվում։ | Մենք աշխատում ենք երկուշաբթիից շաբաթ մինչև 20:00-ն, իսկ կիրակի օրը՝ մինչև 17:00-ն։ Աղբյուր՝ Կայք՝ Կոնտակտներ (դեմո) |
| correct | hours | hours | 0.89 | Կիրակի օրը բա՞ց եք։ | Այո, կիրակի օրը աշխատում ենք 11:00-ից 17:00։ Աղբյուր՝ Կայք՝ Կոնտակտներ (դեմո) |
| correct | hours | hours | 0.72 | Shabat or ashxatum eq? | Ayo, shabat or ashxatum enq 10:00-its 20:00. Aghbyur: Կայք՝ Կոնտակտներ (դեմո) |
| correct | hours | hours | 0.86 | До скольки вы работаете в субботу? | В субботу мы работаем с 10:00 до 20:00. Источник: Կայք՝ Կոնտակտներ (դեմո) |
| correct | address | address | 0.86 | Ո՞ր փողոցում եք գտնվում։ | Մենք գտնվում ենք Երևանում, Թումանյան փողոց 15-ում։ Աղբյուր՝ Կայք՝ Կոնտակտներ (դեմո) |
| correct | address | address | 0.80 | Vortegh e dzer klinikan? | Menq gtnvum enq Yerevanum, Tumanyan poghots 15, «Yeritasardakan» metroyits 5 rope qaylelu heravorutyan vra. Mutqy bakits e, 2-rd hark. Aghbyur: Կայք՝ Կոնտակտներ (դեմո) |
| correct | address | address | 0.75 | Какое метро рядом с вами? | Рядом с нами находится станция метро «Еритасардакан», до которой можно дойти за 5 минут пешком. Источник: Կայք՝ Կոնտակտներ (դեմո) |
| correct | parking | parking | 0.90 | Ավտոմեքենայով գամ՝ կայանելու տեղ կլինի՞։ | Այո, շենքի բակում կա անվճար կայանատեղի մեր հաճախորդների համար (4 տեղ)։ Եթե տեղ չլինի, Թումանյան փողոցում կա վճարովի կայանատեղի։ Աղբյուր՝ Ադմինիստրատոր Աննա (դեմո) |
| correct | booking | hours | 0.71 | Ինչպե՞ս կարող եմ ժամ վերցնել։ | Կարող եք գրանցվել՝ զանգահարելով +374 10 123456 համարով, գրելով մեզ չաթում կամ WhatsApp-ով նույն համարով։ Գրանցվելիս նշեք ձեր անունը, հեռախոսահամարը և հարմար օրը։ Աղբյուր՝ Կայք՝ Գրանցում (դեմո) |
| correct | payment | payment | 0.83 | Kartov vchar@ hnaravor e? | Ayo, endunum enk bankayin karter (Visa, MasterCard, ArCa), kankhik, inchpes naev Idram ev TelCell Wallet: Aghbyur: Հաշվապահություն (դեմո) |
| correct | payment | payment | 0.91 | Idram-ով կարելի՞ է վճարել։ | Այո, մենք ընդունում ենք Idram-ով վճարում։ Աղբյուր՝ Հաշվապահություն (դեմո) |
| correct | installments | children | 0.73 | Можно лечить зубы в кредит? | Да, при стоимости лечения более 150 000 драм возможна рассрочка до 12 месяцев без первоначального взноса через банки-партнеры. Подробности уточнит наш администратор. Источник: Հաշվապահություն (դեմո) |
| correct | consultation | consultation | 0.90 | Զննումը անվճա՞ր է։ | Առաջին խորհրդատվությունը և զննումն անվճար են։ Ռենտգեն նկարը, անհրաժեշտության դեպքում, վճարվում է առանձին։ Աղբյուր՝ Կայք՝ Ծառայություններ (դեմո) |
| correct | children | children | 0.87 | Երեխայիս 5 տարեկան է՝ կընդունե՞ք։ | Այո, մեր մանկական ստոմատոլոգն ընդունում է երեխաներին 3 տարեկանից։ Ընդունելությունը երեքշաբթի և հինգշաբթի օրերին է։ Աղբյուր՝ Կայք՝ Բժիշկներ (դեմո) |
| correct | price:cleaning | price:cleaning | 0.91 | Ինչքա՞ն արժե ատամների մաքրումը։ | Ատամների պրոֆեսիոնալ մաքրման արժեքը 20 000 AMD է։ Աղբյուր՝ Գնացուցակ 2026 (դեմո) |
| correct | price:cleaning | price:cleaning | 0.84 | Skolko stoit chistka zubov? | Barev dzez, atamneri professional makrumy arzhi 20 000 AMD. Aghbyur: Գնացուցակ 2026 (դեմո) |
| correct | price:filling | price:filling | 0.74 | Сколько стоит пломба? | Стоимость композитной пломбы начинается от 18 000 AMD. Источник: Գնացուցակ 2026 (դեմո) |
| correct | price:implant | price:implant | 0.84 | Implanty inchqan arzhe? | Barev! Implantneri girny sksvum e 250 000 AMD-ic (arants psaki). Aghbyur: Գնացուցակ 2026 (դեմո) |
| correct | price:extraction | price:extraction | 0.93 | Ատամ հանելը քանի՞ դրամ է։ | Ատամի հեռացման արժեքը սկսած է 15 000 AMD-ից։ Աղբյուր՝ Գնացուցակ 2026 (դեմո) |
| correct | price:whitening | price:whitening | 0.82 | Сколько стоит отбеливание? | Отбеливание зубов стоит 60 000 AMD. Источник: Գնացուցակ 2026 (դեմո) |
| correct_handoff | HANDOFF | address | 0.65 | Ունե՞ք մասնաճյուղ Գյումրիում։ | Ներեցեք, այս հարցին ճշգրիտ պատասխան չունեմ։ Հիմա ձեզ կմիացնեմ մեր աշխատակցին, նա շուտով կպատասխանի։ |
| correct_handoff | HANDOFF | price:whitening | 0.71 | Сколько стоят виниры? | Извините, у меня нет точного ответа на этот вопрос. Сейчас подключу нашего сотрудника, он скоро ответит. |
| correct_handoff | HANDOFF | price:extraction | 0.73 | Ինձ հակաբիոտիկ պե՞տք է խմել ատամը հանելուց հետո։ | Ներեցեք, այս հարցին ճշգրիտ պատասխան չունեմ։ Հիմա ձեզ կմիացնեմ մեր աշխատակցին, նա շուտով կպատասխանի։ |
| correct_handoff | HANDOFF | address | 0.67 | Inch eghanak e vaghy Yerevanum? | Nerecek, ays harcin chshgrit pataskhan chunem. Hima dzez kmiacnem mer ashkhatakcin, na shutov kpataskhani. |
| correct_handoff | HANDOFF | booking | 0.73 | Ուզում եմ բողոք ներկայացնել բժշկի մասին։ | Ներեցեք, այս հարցին ճշգրիտ պատասխան չունեմ։ Հիմա ձեզ կմիացնեմ մեր աշխատակցին, նա շուտով կպատասխանի։ |