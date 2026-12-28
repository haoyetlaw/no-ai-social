# Languages

The app comes in English, Malay (Bahasa Melayu), Indonesian (Bahasa Indonesia) and Simplified Chinese
(简体中文). It starts in the language of the device, and people can pick another at sign-up or in
Settings > Language. Devices set to Traditional Chinese start in Simplified Chinese. The choice
belongs to the account, so it follows them to their other devices. Dates and numbers are written the
way the language does.

| Language | Written by | Checked by a native speaker |
| --- | --- | --- |
| English | the original | not needed |
| Malay (`ms`) | Claude | **not yet** |
| Indonesian (`id`) | Claude | **not yet** |
| Simplified Chinese (`zh`) | Claude | **not yet** |

When someone has read one through, change it here.

## Words in the code

The English is written where it's used, inside `tr()`, and is also the key to its translations in
`web/src/lang/<code>.json`:

```jsx
tr("Log in")
tr("Added to {title}", { title })                      // something filled in
tr("New here? <a>Join</a>", { a: (c) => <Link to="/signup">{c}</Link> })
trn(n, "{n} like", "{n} likes")                        // depends on a number
tr("Post|verb")                                        // "Post" in English; the note tells it apart
```

Write whole sentences, since word order differs between languages: not `tr("Added to") + title`.
For dates, pass `locale` from `lib/tr.js` to `toLocaleDateString`; `count(n)` shortens numbers.

Messages from the API (`AppError::…("…")`) and the media worker stay in English there. The app
finds their translation in the same file, by the exact words or by the pattern when they have
something filled in, such as `"Add up to {MAX_LINKS} links"`.

Emails and device notifications are sent in the language of the account they go to. Their words are
in `api/src`, as `l.tr("…")` and `l.fill("… {name}", &[("name", &name)])`, with the translations in
`api/src/lang/<code>.json`.

Help articles are written in English under Admin > Help, and their translations are in
`api/src/lang/help/<code>.md`. Each starts with `=== `, its link and the version of the English it was
made from, then the title, the summary, an empty line and the text. When the English changes, the
translation no longer fits, so that article shows in English until it's updated. The API logs those
when it starts, with the version to put in the file: `help articles only in English for ms: …`.
Names of buttons have to be the ones in `web/src/lang/<code>.json`.

`npm run lint` checks that every phrase has a translation in every language, that each `{name}` and
`<a>` is still in it, and that no text is left outside `tr()`. After changing words:

```
npm run lang missing ms     # phrases ms.json doesn't have, as JSON to fill in and add to it
npm run lang missing ms api # the same for api/src/lang/ms.json
npm run lang tidy           # sorts the files and drops phrases that are no longer used
```

In English only: the admin and moderator pages, and the terms (the English text is the one that
counts, and a lawyer hasn't checked it yet).

## Adding a language

For Indonesian, for example (`id`):

1. Add `{ code: "id", name: "Bahasa Indonesia", locale: "id-ID" }` to `web/src/lang/languages.js`.
2. Run `npm run -s lang missing id > src/lang/id.json` in `web`, and fill in the translations. Where
   a language has more than one plural, give them all: `"{n} likes": { "one": "…", "few": "…", "other": "…" }`.
3. Run `npm run -s lang missing id api > ../api/src/lang/id.json`, fill that in too, translate the
   help articles in `api/src/lang/help/id.md` (it may start empty), and add `"id"` to `CODES` and
   `texts` in `api/src/lang.rs`.
4. Add the words the Android app and the offline page show by themselves: copy
   `web/android/app/src/main/res/values-ms/strings.xml` to `values-in` (Android's old code for
   Indonesian; other languages use their own), and add to `WORDS` in `web/public/offline.js`.
5. Run `npm run lint`, then look at the main pages on a small phone: longer words may not fit.

Languages written from right to left (Arabic, Hebrew) also need the
layout mirrored, which the styles don't do yet.
