# TEST.UZ — jonli viktorina (Kahoot uslubida)

Ustoz kompyuterdan o'yinni boshqaradi, o'quvchilar o'z telefonidan **PIN-kod** bilan kiradi (parol yo'q).
Testlarni, savollarni va to'g'ri/noto'g'ri javoblarni ustoz o'zi kiritadi.

## Imkoniyatlar

**Ustoz**
- Login/parol bilan kirish (`ustoz` / `Ustoz12345!` — birinchi marta; o'zgartiring, pastga qarang)
- Test yaratish: **4 variantli** yoki **To'g'ri / Noto'g'ri** savollar, har savolga vaqt (5–120 soniya)
- Matndan tez import: savollarni joylab, to'g'ri javob oldiga `*` qo'yiladi
- Testni tahrirlash, nusxa olish, o'chirish
- O'yin boshlash → 6 xonali PIN → o'quvchilar kirishi → boshlash
- Har savoldan keyin: javoblar taqsimoti, to'g'ri javob, top-5 reyting
- O'yinchini chiqarib yuborish, qo'shilishni qulflash, savolni o'tkazib yuborish
- Oxirida podium, to'liq reyting, natijalarni CSV (Excel) qilib yuklab olish
- Testlar va barcha o'yinlar natijalari **SQLite ma'lumotlar bazasida** saqlanadi ("Natijalar" bo'limida ko'rinadi)

**O'quvchi**
- PIN + ism (parol yo'q), 3-2-1 sanog'i, rangli tugmalar ▲ ◆ ● ■
- Tez javob ko'proq ball beradi (1000 dan 500 gacha), ketma-ket to'g'ri javoblar uchun bonus
- Har savoldan keyin to'g'ri/noto'g'ri, olingan ball va o'rni ko'rinadi
- Internet uzilsa, avtomatik qayta ulanadi va o'yin davom etadi

## Kompyuteringizda ishga tushirish

Node.js **22.13 yoki yangiroq** kerak (SQLite Node ichida o'rnatilgan). Hech narsa o'rnatish shart emas (`npm install` kerak emas).

```
node server.js
```

- Ustoz paneli: http://localhost:3000/#ustoz
- O'quvchilar: http://localhost:3000

Telefonlar bir xil Wi-Fi'da bo'lsa, kompyuteringizning IP manzili orqali kirishi mumkin
(masalan `http://192.168.1.15:3000`). Internet orqali foydalanish uchun pastdagi bo'limga qarang.

## Ustoz loginini va parolini o'zgartirish

Muhit o'zgaruvchilari orqali:

```
TEACHER_LOGIN=ismingiz TEACHER_PASSWORD=KuchliParol123 node server.js
```

## Ma'lumotlar bazasi

Testlar va natijalar `data/test-uz.db` (SQLite) faylida saqlanadi. Server o'chib yonsa ham ular o'chmaydi.
Boshqa joyga saqlash uchun `DATA_DIR` o'zgaruvchisini o'rnating. Zaxira nusxa olish uchun shu faylni ko'chirib qo'ysangiz bo'ladi.
Eski versiyadagi `data/data.json` bo'lsa, birinchi ishga tushishda avtomatik bazaga ko'chiriladi.

## Internetga joylash (Render.com)

Baza fayl bo'lgani uchun serverda **doimiy disk** kerak, aks holda yangilanishda ma'lumot yo'qoladi.
Render'da doimiy disk faqat pullik rejada bor, `render.yaml` shunga moslangan (disk `/var/data` ga ulanadi).

1. Papkani GitHub'ga yuklang.
2. render.com → **New + → Blueprint** → repozitoriyingizni tanlang (`render.yaml` o'qiladi).
3. So'ralganda `TEACHER_PASSWORD` ga kuchli parol kiriting.
4. Tayyor bo'lgach `https://nomingiz.onrender.com` havolasi beriladi.

Qo'lda yaratsangiz: Web Service → Start Command `node server.js`, **Disks** bo'limida disk qo'shing (Mount Path `/var/data`),
Environment'ga `DATA_DIR=/var/data`, `NODE_VERSION=22`, `TEACHER_LOGIN`, `TEACHER_PASSWORD` qo'shing.

### Bilib qo'ying

- Bitta nusxada (instance) ishlating: faol o'yinlar server xotirasida turadi.
- Server qayta ishga tushsa, o'sha paytda davom etayotgan o'yin to'xtaydi (testlar va natijalar saqlanadi).
- Bitta o'yinda 300 tagacha o'yinchi, bir vaqtda 50 tagacha faol o'yin.
- Diskli boshqa xostinglar (Railway, Fly.io, oddiy VPS) ham ishlaydi: `node server.js` va `PORT`, `DATA_DIR` o'zgaruvchilari yetarli.

## Sinov

```
node test/e2e.js
```

To'liq o'yin oqimini (ustoz, 3 o'quvchi, javoblar, reyting, qayta ulanish, 120 o'yinchi yuki, bazada saqlanish) tekshiradi.

## Fayllar

- `server.js` — server (Node.js, tashqi kutubxonasiz; real vaqt aloqasi Server-Sent Events orqali)
- `public/index.html` — butun interfeys (ustoz va o'quvchi)
- `db.js` — ma'lumotlar bazasi (SQLite)
- `data/test-uz.db` — testlar va natijalar (avtomatik yaratiladi)
- `test/e2e.js` — avtomatik sinov
