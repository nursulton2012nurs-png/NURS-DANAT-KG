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

## NURS AI (Groq)

- `POST /api/ai/chat`: сервер Groq'ко чыныгы сурам жөнөтөт, ачкыч `GROQ_API_KEY` серверде гана.
- AI дүкөндүн **актуалдуу каталогун** (`/api/config` менен бир булактан) жана Finik абалын системалык промптко алат. Бааны өзү ойлоп таппайт, төлөмдү ырастабайт.
- Чат тарыхы учурдагы браузер сессиясында сакталат (`sessionStorage`).
- AI иштебесе, чат түшүнүктүү билдирүү көрсөтөт. Каталог жана заказ ага көз каранды эмес.
- **Модель катасы** («model does not exist or you do not have access»): сервер ачкычыңызга жеткиликтүү моделдерди Groq'тан сурап, бирин автоматтык тандайт. Админ → «NURS AI текшерүү» тизмени жана колдонулган моделди көрсөтөт. Туруктуу чечим: Render'де `GROQ_MODEL`ди ошол тизмедеги моделге коюңуз же бош калтырыңыз. Эгер тизме бош болсо, Groq Console'до ачкыч/долбоордун моделге уруксатын текшериңиз.

## Render Environment Variables тизмеси

| Өзгөрмө | Милдеттүү | Түшүндүрмө |
|---|---|---|
| `NODE_ENV` | ✅ | `production` |
| `ADMIN_TOKEN` | ✅ | Узун кокус токен |
| `DATABASE_URL` | ✅ | Render PostgreSQL (Internal URL) |
| `DATABASE_SSL` | – | `false` болсо SSL өчөт |
| `ALLOWED_ORIGINS` | – | Кошумча CORS домендер |
| `PACKAGES_JSON` | – | Каталог (бош болсо демейки 14 товар) |
| `MVP_API_URL`, `MVP_API_KEY` | ✅ (ID текшерүү үчүн) | MVP Shop эндпоинт жана ачкыч |
| `MVP_API_METHOD`, `MVP_AUTH_HEADER`, `MVP_AUTH_SCHEME`, `MVP_ID_FIELD` | – | Сурам формасы |
| `MVP_EXTRA_PARAMS_JSON` | – | `game`/`region` ж.б. (документация боюнча) |
| `MVP_NICKNAME_PATH`, `MVP_REGION_PATH`, `MVP_NOT_FOUND_STATUS` | – | Жоопту окуу |
| `GROQ_API_KEY` | ✅ (AI үчүн) | Groq ачкычы |
| `GROQ_MODEL` | – | Бош = автоматтык |
| `FINIK_API_KEY`, `FINIK_PRIVATE_PEM`, `FINIK_PUBLIC_KEY`, `FINIK_ACCOUNT_ID`, `FINIK_QR_NAME` | Finik үчүн | Төлөм |
| `FINIK_ENV` | – | `beta` же `production` |
| `PUBLIC_SERVER_URL`, `SHOP_SUCCESS_URL` | Finik үчүн | Render жана GitHub Pages даректери |

## Эмне чыныгы тестте текшерилген эмес

Синтаксис гана текшерилген (`node --check`). MVP Shop, Groq, Finik жана PostgreSQL менен чыныгы сурамдар иштетилген эмес. Аларды Render'ге Deploy кылгандан кийин сиз текшересиз (Админ → Диагностика).

## Жергиликтүү иштетүү

```bash
npm install
cp .env.example .env   # толтуруңуз
npm start
```
