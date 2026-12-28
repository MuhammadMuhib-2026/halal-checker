# Halal Checker

Check food labels from photos, and find halal restaurants in any city. Free, in 13 languages, and it works like an app on a phone.

### [Open the app](https://muhammadmuhib-2026.github.io/halal-checker/)

| Check a label | Find halal food | In your language |
|---|---|---|
| ![A biscuit pack marked Not sure, because it has beef](docs/check.png) | ![Buttons that open halal restaurants, groceries and mosques in a map app](docs/restaurants.png) | ![The app in Urdu](docs/urdu.png) |

I'm a Muslim student in Korea, and I couldn't tell from the pack whether a biscuit was okay to eat. This app started with that biscuit.

## How it works

There is no server. Everything runs in the visitor's own browser, so the app never sleeps, nobody waits in line, and it costs nothing to run.

**Food check.** Photos never leave the phone.

1. `reader.js` straightens the photo, finds the text lines, and reads the letters with small neural networks. It handles curved cans, light print on dark packs and sideways photos. Several photos around one product are joined into one answer.
2. `checker.js` compares the text with the word lists in `data/words.json`. It allows one misread letter.

The app finds the pack's letters by itself, or you can pick the language. It reads packs in Korean, Japanese, Chinese, Russian, and languages with Latin letters: English, French, German, Spanish, Italian, Portuguese, Dutch, Turkish, Indonesian, Malay, Swedish, Danish and Norwegian. The first visit downloads about 35 to 45 MB. After that, checking food works without internet.

**Halal restaurants.** No keys, no cost.

- Big buttons open a search in the visitor's own map app: Naver Map in Korea, Amap in China, Yandex Maps in Russia and parts of Central Asia, and Google Maps elsewhere.
- `places.js` also shows places from OpenStreetMap: tagged as halal, cuisines that are often halal ("ask first"), and mosques. The city, or the location if someone shares it, is sent to OpenStreetMap for this.
- `marks.js` keeps halal marks and restaurants that people add.

## Try it on your computer

Install Python, then run `py start.py` (Mac or Linux: `python3 start.py`). Opening `index.html` by itself doesn't work.

## Put it online for free with GitHub Pages

1. Make a **public** repository on GitHub and upload everything in this folder.
2. In the repository, open **Settings > Pages**, choose **Deploy from a branch**, then `main` and `/ (root)`, and save.
3. After a few minutes the app is at `https://YOUR-NAME.github.io/REPOSITORY/`.

GitHub Pages has a soft limit of 100 GB a month, about 2,000 new visitors. People who come back download almost nothing.

## Let everyone share halal marks

Until you do this, marks stay on each person's own phone. It needs a free Firebase project (the Spark plan, no card).

1. On https://console.firebase.google.com create a project. You can turn Google Analytics off.
2. Open **Authentication > Sign-in method** and turn on **Anonymous**.
3. Open **Firestore Database**, create a database, then open **Rules**, paste everything from `firestore.rules`, and publish.
4. In **Project settings**, add a web app, and copy `apiKey` and `projectId` into `config.js`. These two are made to be public. The rules protect the data.

Look at new marks and restaurants in the Firebase console now and then, and delete wrong ones.

## What I learned from testing

_Coming soon: I'm testing the app with Muslim students at Woosong University._

- **What people tried to do:**
- **Where they got stuck:**
- **What I changed because of it:**

## What the results mean

| Result | Meaning |
|---|---|
| Halal | The list was read, and nothing suspicious was in it. This is by ingredients only, not a certificate |
| Not sure | Meat, gelatin, shortening, traces of pork or unreadable lines, and no halal logo |
| Not halal | Pork, blood or alcohol is in the text |

If someone ticks "I can see a halal logo", "Not sure" becomes "Halal". Pork and alcohol stay "Not halal".

## Limits

- It can misread labels, especially blurry or shiny ones, or a photo that cuts off part of the list.
- It knows only the languages above. A list in another language gives "Not sure".
- Muslims differ on some ingredients, such as whey, carmine, flavorings and tiny amounts of alcohol. The levels in `data/words.json` need review by someone qualified.
- The word lists and translations need checking by native speakers.
- A restaurant found on a map or marked by a user is not certified. Ask before you eat.
- It doesn't recognise halal logos by itself.

## How it was made

I came up with the idea, chose the features, and tested each version. I built the code together with Claude, an AI assistant.

## Thanks to

Text finder, Korean reader and Chinese/Japanese reader: [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR) through [RapidOCR](https://github.com/RapidAI/RapidOCR) (Apache 2.0). Latin and Russian readers: [EasyOCR](https://github.com/JaidedAI/EasyOCR) (Apache 2.0), converted to ONNX. [ONNX Runtime](https://onnxruntime.ai) (MIT). [Leaflet](https://leafletjs.com) (BSD 2-Clause). Marcellus font (OFL). Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors (ODbL).
