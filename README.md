# SRT Multiview

Bir nechta SRT manbani (8 tagacha) bitta ekranda ko'rsatadigan monitoring devori. Faqat caller rejimi: manbalarga o'zi ulanadi, hech narsani qayta kodlamaydi va tarqatmaydi. Tasvir to'g'ridan-to'g'ri kompyuter ekraniga (framebuffer) chiziladi, ovoz ovoz kartasidan chiqadi.

## Talablar

- Debian yoki Ubuntu, x86_64
- Ekran `/dev/fb0` orqali ko'rinishi kerak (grafik ish stoli shart emas)
- Intel GPU bo'lsa dekod GPU da ishlaydi (VAAPI), bo'lmasa CPU da
- Ixtiyoriy: Elgato Stream Deck (15 tugmali), ovoz kartasi

## O'rnatish

```bash
git clone https://github.com/azamatumar/multiview-monitoring.git && cd multiview-monitoring
./install.sh --check   # faqat tekshiradi, hech narsani o'zgartirmaydi
./install.sh           # Docker ni o'rnatadi (yo'q bo'lsa), quradi va ishga tushiradi
```

O'rnatilgach boshqaruv sahifasi: `http://<kompyuter-IP>:8787/` (faqat ichki tarmoqdan).

Kompyuter yonganda dastur o'zi ishga tushadi. Tok kelganda kompyuterning o'zi yonishi uchun BIOS da `Restore AC Power Loss = Power On` ni yoqing.

| Buyruq | Vazifasi |
|---|---|
| `./start.sh` | qayta qurish va qayta ishga tushirish (sozlama o'zgargach ham) |
| `./stop.sh` | to'xtatish (to'xtatilgan holatda qayta yuklashda o'zi yonmaydi) |
| `./uninstall.sh` | konteyner va image ni olib tashlash |
| `docker logs -f srt-multiview` | jurnal |

## Sozlash

`multiview.env` fayli (namunasi `multiview.env.example`). O'zgartirgach `./start.sh`.

| Sozlama | Ma'nosi |
|---|---|
| `PORT` | boshqaruv sahifasi porti |
| `GRID_FPS`, `FULL_FPS` | grid va katta ekrandagi kadr tezligi; olib tashlansa manba tezligida |
| `ALSA_DEVICE` | ovoz chiqadigan qurilma |
| `SHEET_ID`, `SHEET_GID` | o'yinlar jadvali (Google Sheets) |
| `SOURCE_HOST_LOW`, `SOURCE_HOST_HIGH` | manbalar joylashgan hostlar |
| `HWACCEL=none` | dekodni majburan CPU da qilish |
| `WAN_PORT` | tashqi tarmoq uchun ikkinchi, parolsiz port (ehtiyot bo'ling) |

Manbalar, layout va ovoz boshqaruv sahifasidan o'zgartiriladi va `data/config.json` da saqlanadi.

## O'yinlar jadvali

Dastur Google Sheets jadvalini har 5 daqiqada CSV qilib o'qiydi. Ustunlar: tur, sana (`kk.oo.yyyy`), o'yin, mahalliy vaqt, hostname, port, stream ID.

- Bugungi sanadagi har bir port bitta ekranga tushadi, ekran nomi o'yin nomiga almashadi, layout o'yinlar soniga moslanadi.
- Port 9960–9979 oralig'ida bo'lsa manba `SOURCE_HOST_LOW` da, aks holda `SOURCE_HOST_HIGH` da.
- Caller porti: jadvaldagi port yoki port + 1 (sahifadagi "Caller porti" tanlovi).
- Bir portda ikkita o'yin bo'lsa, ekran keyingisiga boshlanishidan 45 daqiqa oldin o'tadi.
- Jadval yopiq bo'lsa, `data/schedule.csv` dagi saqlangan nusxa ishlatiladi.
- Sahifadagi "Jadval bo'yicha avtomatik" belgisini olib tashlasangiz, manbalar qo'lda boshqariladi.

## Stream Deck (15 tugma)

```
 1   2   3   4   5
 6   7   8   −   +
 T1  T2  T3  T4  JIM
```

| Tugma | Amal |
|---|---|
| 1–8, bir marta | shu manbani tinglash |
| 1–8, yana bosish | katta ekranga chiqarish / gridga qaytish |
| 1–8, 1.5 soniya ushlab turish | manbani yoqish yoki o'chirish |
| T1–T4 | shu trekni yakka eshitish; yana bosilsa hamma treklar |
| − / + | ovoz, 5% qadam |
| −, 0.8 soniya ushlab turish | ekranni qoraytirish; istalgan tugma qayta yoqadi |
| JIM | ovozni o'chirish; yana bosilsa qaytarish |
| JIM, 0.8 soniya ushlab turish | layoutni 2 → 4 → 6 → 8 almashtirish |

## Ichki tuzilishi

- `server/srt.js` — ffmpeg buyruqlari (faqat caller, faqat xom tasvir va PCM chiqishi)
- `server/engine.js` — manbalar, ovoz, katta ekran yordamchisi, jadvalni qo'llash
- `server/compositor.js`, `server/text.js`, `server/layout.js` — devorni chizish
- `server/streamdeck.js` — Stream Deck
- `server/schedule.js` — o'yinlar jadvali
- `server/fonts/` — tayyor harflar rasmi; `tools/mkatlas.py` bilan qayta yaratiladi
- `public/` — boshqaruv sahifasi

Tekshiruv: `npm run check`.
