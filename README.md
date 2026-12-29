# Ghar Ka Number

Families who live in different cities run out of things to say on the phone, and the older stories never come up. Ghar Ka Number is a family Tambola game where some numbers carry those stories: when 84 is called, the game stops and everyone hears the relative who came to the city in 1984, in their own voice.

Each person hears the host in English or any of ten Indian languages. Anyone can hold a button and answer, and the answer reaches every phone with subtitles in that person's language.

## What each Sarvam product does

| Product | Job | Without it |
|---|---|---|
| Saaras v4 | Turns stories and answers in Indian languages into text | No subtitles and no suggested number |
| Sarvam Translate | Subtitles every story and answer in each host language | Relatives who do not share a language cannot follow each other |
| Bulbul v4 Flash | Voices the host, 90 calls in each language | No shared game across languages |
| Sarvam 105B | Finds the number in a story, even when it is said in words | The organiser tags every story by hand |
| Sarvam Prism | Scores whether a story may be private, so the organiser must check with the person again | A painful story could surprise the family |

Code, not AI, shuffles the numbers, deals the tickets and checks every claim. Code also checks the number that Sarvam 105B suggests: it must be an exact quote from what the person said.

## Run it

You need Node 22 or later, Python 3.10 or later, and a Sarvam API key.

```bash
cd ghar-ka-number
npm install
# Create a UTF-8 file named .dev.vars holding: SARVAM_API_KEY=your-key   (git ignores it)
python make_languages.py      # adds eight languages with Sarvam Translate
python make_calls.py --try    # one number in each language, to hear the host
python make_calls.py          # every host clip
npm run dev
```

## The guided demo

`/try` plays a two-minute game with two real family recordings, a fixed order and scripted players, and says so on screen. It uses the same screens as a real room, but every sound and subtitle is saved in advance, so it needs no sign-up, key or credit. `make_demo.py` builds it from your own recordings and explains how at the top. The home page shows the demo button only when the demo exists.

## Test it

```bash
npm test
```

This checks 10,000 tickets, then plays full games with six connected players against the real server code. A stand-in answers for Sarvam, so tests need no key and spend no credit.

## Put it online

It runs on Cloudflare's free Workers plan, with no database to set up.

```bash
npx wrangler login
npx wrangler secret put SARVAM_API_KEY
npm run deploy
```

Deploying stops if a host clip is missing or a test fails. `npm run check-ready` also checks that the guided demo is in place. Open the site with `?test` on the end to make a practice room that is left out of the totals at `/api/proof`.

## Privacy

- The organiser must confirm that each person agreed to be heard.
- Anyone in the room can remove any story or answer once it has been played.
- Rooms and recordings are deleted after 7 days unless the organiser keeps them.
- The totals hold counts only: no names, words or recordings.

## Limits

- Anyone with the site link can open a room, and each story or answer spends Sarvam credit.
- A story can be up to 30 seconds and an answer up to 15 seconds.
- Older iPhones may not be able to read a WhatsApp voice note. Add it from an Android phone or a computer.
- Players who join with a link are trusted: there are no accounts.

## Licence

MIT. The Anek typefaces are under the SIL Open Font License 1.1.
