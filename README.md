# NURS DANAT KG

Free Fire алмаздар, ваучерлер жана LVL прокачка дүкөнү.
Frontend: `index.html` (GitHub Pages). Backend: `server.js` (Render, Node.js + Express).

## Файлдар

| Файл | Милдети |
|---|---|
| `index.html` | Сайт: каталог, заказ, NURS AI, админ панели |
| `server.js` | API: каталог, ID текшерүү, заказ, Finik, админ, Groq AI |
| `package.json` | Көз карандылыктар (`"type": "module"`, Node 18.17+) |
| `.env.example` | Environment Variables үлгүсү |

## "Каталог жүктөлгөн жок: Load failed" ката эмне үчүн чыкты

Мен сиздин `/api/config` иштээрин жана 14 товар кайтарарын эске алдым. Ошондуктан негизги күмөндөр:

1. **Render бекер планы уктап калат.** Биринчи сурамга 30–60 сек. кетет, ал убакытта Render CORS баштары жок 502/503 кайтарат. Safari/iPhone муну "Load failed" деп көрсөтөт. Эски код күтпөй, кайра аракет кылбай жатты.
2. **CORS.** Эски серверде уруксат жок origin үчүн ката ыргытылып, жооп CORS баштарысыз кетчү.
3. **Helmet `Cross-Origin-Resource-Policy`** демейки `same-origin` болчу.

Оңдоолор: `index.html` ойгонууну 4 жолу кайра аракет менен күтөт (25 сек. таймаут), "Кайра жүктөө" баскычы бар. Серверде `cross-origin` CORP, туура CORS жана `/api/config` ар дайым JSON кайтарат.

Текшерүү: браузерде `https://nurs-danat-kg-1.onrender.com/api/config` ачыңыз. Эгер `Access-Control-Allow-Origin` жок болсо, Render'де Deploy логун караңыз.

## Орнотуу

### Render (Web Service)
1. GitHub репозиторийге бардык файлдарды салыңыз (`.env` эмес!).
2. Render: **Build Command** `npm install`, **Start Command** `npm start`.
3. **Render PostgreSQL** түзүп, `DATABASE_URL` (Internal) жазыңыз. Production'до ансыз заказ API'лери 503 кайтарат.
4. `.env.example` боюнча Environment Variables'ти толтуруңуз. Милдеттүү: `NODE_ENV`, `ADMIN_TOKEN`, `DATABASE_URL`.
5. Deploy кылыңыз. Логто `NURS DANAT KG API listening` чыгышы керек.

### GitHub Pages
Репозиторийдин `index.html` файлын  жарыялаңыз. API дареги `index.html` ичиндеги `API_BASE` өзгөрмөсүндө.

## API маршруттары

`GET /health` · `GET /api/config` · `POST /api/player/validate` · `POST /api/orders` · `GET /api/orders/:id` ·
`POST /api/payments/finik/create` · `POST /api/webhooks/finik` · `GET /api/admin/orders` ·
`POST /api/admin/orders/:id/review` (`{"decision":"approve"|"reject"}`) · `POST /api/ai/chat`

Admin маршруттары `Authorization: Bearer <ADMIN_TOKEN>` талап кылат.

## Заказ агымы

`pending` → (Finik төлөм түзүлдү) `payment_created` → (webhook ырастады) `paid` → (админ) `approved`.
Заказ **төлөм ырасталмайынча бекитилбейт**. Бекитүү үчүн `paid` болушу керек. `reject` болгону `pending` заказга иштейт.

## Белгилүү тобокелдиктер жана текшерүү керек жерлер

1. **MVP Shop API формат.** `lookupPlayer()` сурам `POST {playerId}` + `Bearer` ачкыч, жооп `{valid:true, player:{id,name,region}}` деп күтөт. Бул сиздин мурунку кодуңуздагы форматты сактайт, бирок MVP Shop документациясы менен дал келерин мен текшере алган жокмун. Дал келбесе, ошол функцияны гана өзгөртүңүз. Ачкыч табылмайынча заказ түзүүгө болбойт.
2. **Finik.** Кол тамга `@mancho.devs/authorizer` `Signer` аркылуу, webhook проверкасы ошол эле. Чыныгы төлөм менен (алгач `FINIK_ENV=beta`) сынап көрүңүз. Мен чыныгы ачкычсыз муну иштетип көргөн жокмун. Webhook URL: `PUBLIC_SERVER_URL/api/webhooks/finik`.
3. **`@mancho.devs/authorizer`** `package.json`'до `latest` деп турат (версиясын билбегендиктен). Иштеп жаткан версияңызды `npm ls @mancho.devs/authorizer` менен көрүп, бекитип коюңуз.
4. **Токтоп калган заказ.** Төлөм түзүү учурунда сервер өчүп калса, заказ `payment_creating` абалында калышы мүмкүн (кол менен базада оңдоого болот).
5. **Админ токен** браузерде сакталбайт, ар бетте кайра киргизилет. Токен ачыкка чыкса, Render'де алмаштырыңыз.
6. **Rate limit** эстутумда (бир инстанс үчүн). Бир нече инстанс болсо, Redis керек.
7. **Render бекер планы** уктайт. Бир аз туруктуу болушу үчүн акы төлөнгөн план же тышкы ping (мис. UptimeRobot `/health`) колдонсоңуз болот.

## MVP Shop: HTTP 400 диагностикасы

Документация болмоюнча форматты божомолдобойбуз. Сурам бүт Render Environment аркылуу тууралланат:

| Өзгөрмө | Мааниси |
|---|---|
| `MVP_API_URL` | Эндпоинт. ID жолдо болсо `{id}` коюңуз |
| `MVP_API_METHOD` | `POST` (демейки) же `GET` |
| `MVP_AUTH_HEADER` / `MVP_AUTH_SCHEME` | Ачкыч берилүүчү баш жана схема (`Bearer` же бош) |
| `MVP_ID_FIELD` | ID талаасынын аты (демейки `playerId`) |
| `MVP_EXTRA_PARAMS_JSON` | Кошумча талаалар, мис. `{"game":"freefire"}` |
| `MVP_NICKNAME_PATH` / `MVP_REGION_PATH` | Жооптогу никнейм/регион жолу, мис. `data.nickname` |

**Себепти табуу:** Админ панели → «MVP Shop диагностикасы» → оюн ID жазып «MVP жообун көрүү». Ал MVP'ге чыныгы сурам жөнөтүп, анын HTTP статусун жана жооп текстин көрсөтөт (ачкыч `[REDACTED]` болот), ошондой эле кандай талаалар жөнөтүлгөнүн (`request`) көрсөтөт. 400 жоопундагы текст жетишпеген/туура эмес талааны айтат.
Ошол эле маалымат Render Logs'то `MVP Shop API HTTP ...` сабында.

## Жергиликтүү иштетүү

```bash
npm install
cp .env.example .env   # толтуруңуз
npm start
```
