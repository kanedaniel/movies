# Melbourne Movie Times (damovies.cool)

A single page showing session times across Melbourne cinemas, with film details from TMDB.

**Cinemas:** ACMI, The Astor, Brunswick Picture House, Cinema Nova, Coburg Drive-In, Eclipse, Hoyts Melbourne Central, IMAX Melbourne, Lido, Palace Como, Palace Kino, Palace Westgarth, Pentridge, Sun Theatre, Thornbury Picture House.

## How it works

1. Through the early morning a GitHub Action (`.github/workflows/scrape.yml`) runs up to five times, because GitHub often starts them late. Each run skips itself if the times are under three hours old and every cinema worked. Otherwise it visits every cinema's site, tidies the titles, looks each film up on TMDB and saves `data/sessions.json` to `main`.
2. GitHub Pages serves `main` as damovies.cool. `index.html` reads that file. There is no server.

Every pull request runs the tests and a trial scrape on GitHub without touching the site.

## Fixing a wrong film

When the matcher isn't sure, it lists the film in the "Films to check" issue, where each candidate has a **Use this** link.

**By hand.** Fixes live in `data/tmdb-overrides.json`: `"Title": 12345` for a film, `"Title": { "id": 1920, "type": "tv" }` for TV, `"Title": false` for not a film. Use `"Crash (1996)"` when two films share a title. Capitals and punctuation don't matter.

## Titles and tags

`src/title-pipeline.js` turns `DUNE: PART THREE - IMAX 70MM` into "Dune: Part Three" with the tags `IMAX` and `70mm`, and `Holiday, The` into "The Holiday". New festivals and recurring strands go in `data/title-rules.json`. Unknown festival codes are flagged in the "Films to check" issue.

## When something breaks

- **One cinema fails:** its last good times stay up with a note. After about a day and a half of failing, even for only some days of the week, a "cinema scraper has stopped working" issue opens.
- **TMDB fails:** films keep the details they had last time. After three runs a "film details aren't loading" issue opens.
- **Most cinemas fail:** nothing is saved, and the job fails so GitHub sends an email.
- **The live site goes blank:** about every hour another Action (`.github/workflows/check-site.yml`) looks at the live site. If the listings are blank or broken it has GitHub publish the site again, and if that doesn't work a "site is down" issue opens.
- **The job stops running:** the page says when times were last updated, and never shows a past day as today.

## Running it locally

Needs Node 22+ and Chrome, Brave or Edge.

```bash
npm install
npm test               # title and data tests
npm run scrape:test    # today only, saved to test-output/ (TMDB_API_KEY optional)
```

On GitHub, the only setup is a repository secret named `TMDB_API_KEY`.

## License

MIT
